import zlib from 'node:zlib';
import { tiffBlockOf } from './exif';

/**
 * The EXIF block and the XMP packet of a JPEG or a PNG as the file stores them, and the file with either one replaced. The bytes
 * of the picture are never decoded or encoded: a block is cut out of the container and another put in its place, so the pixels stay
 * what they were.
 */

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_SOS = 0xda;
const JPEG_EOI = 0xd9;
const JPEG_APP0 = 0xe0;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const JPEG_APP12 = 0xec;
const JPEG_APP13 = 0xed;
const JPEG_COM = 0xfe;
const JPEG_MARKER_PREFIX = 0xff;
const MARKER_BYTES = 2;
const LENGTH_BYTES = 2;
/** The longest payload of one JPEG segment: its length field counts itself. */
const JPEG_MAX_PAYLOAD = 0xffff - LENGTH_BYTES;
const MAX_JPEG_SEGMENTS = 4096;
const EXIF_SIGNATURE = Buffer.from('Exif\0\0', 'latin1');
const XMP_SIGNATURE = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const ICC_PROFILE_SIGNATURE = Buffer.from('ICC_PROFILE\0', 'latin1');
/** Markers that stand alone, without a length. */
const STANDALONE_MARKERS: ReadonlySet<number> = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8]);
const JPEG_STRIP_MARKERS: ReadonlySet<number> = new Set([JPEG_APP1, JPEG_APP12, JPEG_APP13, JPEG_COM]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHUNK_OVERHEAD = 12;
const MAX_PNG_CHUNKS = 8192;
const PNG_EXIF = 'eXIf';
const PNG_TEXT = 'iTXt';
const PNG_ZTXT = 'zTXt';
const PNG_DATA = 'IDAT';
const PNG_END = 'IEND';
const PNG_HEADER = 'IHDR';
const PNG_XMP_KEYWORD = 'XML:com.adobe.xmp';
/** Ancillary PNG metadata chunks removed by lossless stripping; colour and geometry chunks (iCCP, sRGB, gAMA, cHRM, pHYs) stay. */
const PNG_STRIP_CHUNKS: ReadonlySet<string> = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

const WEBP_RIFF = Buffer.from('RIFF', 'latin1');
const WEBP_SIGNATURE = Buffer.from('WEBP', 'latin1');
const WEBP_HEADER_BYTES = 12;
const WEBP_CHUNK_HEADER_BYTES = 8;
const MAX_WEBP_CHUNKS = 4096;
const WEBP_VP8X_BYTES = 10;
const WEBP_FLAG_ANIM = 0x02;
const WEBP_FLAG_XMP = 0x04;
const WEBP_FLAG_EXIF = 0x08;
const WEBP_FLAG_ALPHA = 0x10;
const WEBP_FLAG_ICCP = 0x20;

/** A file that cannot be walked as the container its name says: cut short, or not that container. */
export class ImageContainerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageContainerError';
  }
}

/** What a container holds of each block: the TIFF structure of the EXIF block and the text of the XMP packet. */
export interface EmbeddedBlocks {
  exif: Buffer | null;
  xmp: string | null;
}

interface JpegSegment {
  marker: number;
  /** Offset of the 0xFF that starts the segment, and the offset after its last byte. */
  start: number;
  end: number;
  payload: Buffer;
}

/** The segments before the picture data (up to the start of the scan). */
function jpegSegments(file: Buffer): JpegSegment[] {
  if (file.length < MARKER_BYTES || !file.subarray(0, MARKER_BYTES).equals(JPEG_SOI)) throw new ImageContainerError('The file is not a JPEG.');
  const segments: JpegSegment[] = [];
  let at = MARKER_BYTES;
  while (at + MARKER_BYTES <= file.length) {
    if (file[at] !== JPEG_MARKER_PREFIX) throw new ImageContainerError('The JPEG has bytes between its segments.');
    const marker = file[at + 1];
    if (marker === JPEG_MARKER_PREFIX) {
      at += 1;
      continue;
    }
    if (marker === JPEG_SOS || marker === JPEG_EOI) break;
    if (STANDALONE_MARKERS.has(marker)) {
      at += MARKER_BYTES;
      continue;
    }
    if (at + MARKER_BYTES + LENGTH_BYTES > file.length) throw new ImageContainerError('The JPEG is cut short.');
    const length = file.readUInt16BE(at + MARKER_BYTES);
    const end = at + MARKER_BYTES + length;
    if (length < LENGTH_BYTES || end > file.length) throw new ImageContainerError('The JPEG is cut short.');
    segments.push({ marker, start: at, end, payload: file.subarray(at + MARKER_BYTES + LENGTH_BYTES, end) });
    at = end;
  }
  return segments;
}

const startsWith = (payload: Buffer, signature: Buffer): boolean => payload.length >= signature.length && payload.subarray(0, signature.length).equals(signature);

interface PngChunk {
  type: string;
  start: number;
  end: number;
  data: Buffer;
}

/** The chunks of a PNG up to and including IEND: every chunk the file has, before the picture data and after it. */
function pngChunks(file: Buffer): PngChunk[] {
  if (file.length < PNG_SIGNATURE.length || !file.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new ImageContainerError('The file is not a PNG.');
  const chunks: PngChunk[] = [];
  let at = PNG_SIGNATURE.length;
  while (at + PNG_CHUNK_OVERHEAD <= file.length) {
    if (chunks.length >= MAX_PNG_CHUNKS) throw new ImageContainerError('The PNG exceeds the chunk limit.');
    const length = file.readUInt32BE(at);
    const end = at + PNG_CHUNK_OVERHEAD + length;
    if (end > file.length) throw new ImageContainerError('The PNG is cut short.');
    const type = file.toString('latin1', at + 4, at + 8);
    chunks.push({ type, start: at, end, data: file.subarray(at + 8, at + 8 + length) });
    if (type === PNG_END) break;
    at = end;
  }
  return chunks;
}

/** The iTXt text of the XMP packet: keyword, a 0, the compression flag and method, two NUL-ended strings, then the text. */
function xmpOfItxt(data: Buffer): string | null {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 0 || data.toString('latin1', 0, keywordEnd) !== PNG_XMP_KEYWORD) return null;
  const compressed = data[keywordEnd + 1] === 1;
  let at = keywordEnd + 3;
  for (let strings = 0; strings < 2; strings++) {
    const end = data.indexOf(0, at);
    if (end < 0) return null;
    at = end + 1;
  }
  const text = data.subarray(at);
  try {
    return (compressed ? zlib.inflateSync(text, { maxOutputLength: 1024 * 1024 }) : text).toString('utf8');
  } catch {
    throw new ImageContainerError('The XMP packet of the PNG is damaged.');
  }
}

/** The zTXt text of the XMP packet: keyword, a 0, compression method (0 = deflate), then zlib-compressed text. */
function xmpOfZtxt(data: Buffer): string | null {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 0 || data.toString('latin1', 0, keywordEnd) !== PNG_XMP_KEYWORD) return null;
  if (keywordEnd + 2 > data.length || data[keywordEnd + 1] !== 0) {
    throw new ImageContainerError('The XMP packet of the PNG is damaged.');
  }
  try {
    return zlib.inflateSync(data.subarray(keywordEnd + 2), { maxOutputLength: 1024 * 1024 }).toString('utf8');
  } catch {
    throw new ImageContainerError('The XMP packet of the PNG is damaged.');
  }
}

/** The blocks of a JPEG, PNG, or WebP file; null for a block it has not. */
export function readEmbeddedBlocks(file: Buffer, container: 'jpeg' | 'png' | 'webp'): EmbeddedBlocks {
  if (container === 'jpeg') {
    const segments = jpegSegments(file).filter((segment) => segment.marker === JPEG_APP1);
    const exif = segments.find((segment) => startsWith(segment.payload, EXIF_SIGNATURE));
    const xmp = segments.find((segment) => startsWith(segment.payload, XMP_SIGNATURE));
    return {
      exif: exif ? tiffBlockOf(exif.payload) : null,
      xmp: xmp ? xmp.payload.subarray(XMP_SIGNATURE.length).toString('utf8') : null,
    };
  }
  if (container === 'webp') {
    const chunks = webpChunks(file);
    const exif = chunks.find((chunk) => chunk.type === 'EXIF');
    const xmp = chunks.find((chunk) => chunk.type === 'XMP ');
    return {
      exif: exif ? tiffBlockOf(exif.data) : null,
      xmp: xmp ? xmp.data.toString('utf8') : null,
    };
  }
  const found = pngBlocksOf(pngChunks(file));
  return { exif: found.exif ? tiffBlockOf(found.exif.data) : null, xmp: found.xmp?.text ?? null };
}

/** The eXIf chunk and the XMP iTXt/zTXt chunk of a PNG, wherever they stand in it (before the picture data or after it). Reader and writer both take them from here. */
function pngBlocksOf(chunks: readonly PngChunk[]): { exif?: PngChunk; xmp?: PngChunk & { text: string } } {
  const exif = chunks.find((chunk) => chunk.type === PNG_EXIF);
  for (const chunk of chunks) {
    if (chunk.type === PNG_TEXT) {
      const text = xmpOfItxt(chunk.data);
      if (text !== null) return { exif, xmp: { ...chunk, text } };
    } else if (chunk.type === PNG_ZTXT) {
      const text = xmpOfZtxt(chunk.data);
      if (text !== null) return { exif, xmp: { ...chunk, text } };
    }
  }
  return { exif };
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  if (payload.length > JPEG_MAX_PAYLOAD) throw new ImageContainerError('The block is larger than one JPEG segment holds.');
  const head = Buffer.alloc(MARKER_BYTES + LENGTH_BYTES);
  head[0] = JPEG_MARKER_PREFIX;
  head[1] = marker;
  head.writeUInt16BE(payload.length + LENGTH_BYTES, MARKER_BYTES);
  return Buffer.concat([head, payload]);
}

/** The JPEG with its EXIF block and/or XMP packet set to the given ones (a block left out stays as the file has it). */
function withJpegBlocks(file: Buffer, blocks: Partial<{ exif: Buffer; xmp: Buffer }>): Buffer {
  const segments = jpegSegments(file);
  const exifSegment = jpegSegmentOf(segments, EXIF_SIGNATURE);
  const xmpSegment = jpegSegmentOf(segments, XMP_SIGNATURE);
  const made = (signature: Buffer, block: Buffer): Buffer => jpegSegment(JPEG_APP1, Buffer.concat([signature, block]));

  // The segments that exist are replaced from the last to the first, so the offsets of the ones before stay as they were read.
  let out = file;
  const replaced = [
    { segment: xmpSegment, signature: XMP_SIGNATURE, block: blocks.xmp },
    { segment: exifSegment, signature: EXIF_SIGNATURE, block: blocks.exif },
  ].sort((a, b) => (b.segment?.start ?? 0) - (a.segment?.start ?? 0));
  for (const { segment, signature, block } of replaced) {
    if (segment && block) out = Buffer.concat([out.subarray(0, segment.start), made(signature, block), out.subarray(segment.end)]);
  }
  const added: Buffer[] = [];
  if (blocks.exif && !exifSegment) added.push(made(EXIF_SIGNATURE, blocks.exif));
  if (blocks.xmp && !xmpSegment) added.push(made(XMP_SIGNATURE, blocks.xmp));
  if (added.length === 0) return out;
  // A new block follows the JFIF header when the file starts with one, otherwise it comes first.
  const first = segments[0];
  const at = first?.marker === JPEG_APP0 ? first.end : MARKER_BYTES;
  return Buffer.concat([out.subarray(0, at), ...added, out.subarray(at)]);
}

function jpegSegmentOf(segments: readonly JpegSegment[], signature: Buffer): JpegSegment | undefined {
  return segments.find((segment) => segment.marker === JPEG_APP1 && startsWith(segment.payload, signature));
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const out = Buffer.alloc(PNG_CHUNK_OVERHEAD + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return out;
}

function xmpChunk(packet: Buffer): Buffer {
  return pngChunk(PNG_TEXT, Buffer.concat([Buffer.from(`${PNG_XMP_KEYWORD}\0\0\0\0\0`, 'latin1'), packet]));
}

/** The PNG with its eXIf chunk and/or XMP iTXt chunk set; a new one goes right after the header chunk, before the picture data. */
function withPngBlocks(file: Buffer, blocks: Partial<{ exif: Buffer; xmp: Buffer }>): Buffer {
  const chunks = pngChunks(file);
  if (chunks[0]?.type !== PNG_HEADER) throw new ImageContainerError('The PNG does not start with its header chunk.');
  const { exif: existingExif, xmp: existingXmp } = pngBlocksOf(chunks);
  const pieces: Buffer[] = [file.subarray(0, PNG_SIGNATURE.length)];
  for (const chunk of chunks) {
    if (chunk === existingExif && blocks.exif) pieces.push(pngChunk(PNG_EXIF, blocks.exif));
    else if (chunk.start === existingXmp?.start && blocks.xmp) pieces.push(xmpChunk(blocks.xmp));
    else pieces.push(file.subarray(chunk.start, chunk.end));
    if (chunk.type === PNG_HEADER) {
      if (blocks.exif && !existingExif) pieces.push(pngChunk(PNG_EXIF, blocks.exif));
      if (blocks.xmp && !existingXmp) pieces.push(xmpChunk(blocks.xmp));
    }
  }
  const last = chunks[chunks.length - 1];
  pieces.push(file.subarray(last.end));
  return Buffer.concat(pieces);
}

interface WebpChunk {
  type: string;
  data: Buffer;
}

/** Parses RIFF WEBP chunks with strict size, RIFF padding, and chunk-count limits (RFC 9649). */
function webpChunks(file: Buffer): WebpChunk[] {
  if (
    file.length < WEBP_HEADER_BYTES ||
    !file.subarray(0, 4).equals(WEBP_RIFF) ||
    !file.subarray(8, 12).equals(WEBP_SIGNATURE)
  ) {
    throw new ImageContainerError('The file is not a WebP container.');
  }
  const riffSize = file.readUInt32LE(4);
  const containerEnd = 8 + riffSize;
  if (riffSize < 4 || containerEnd > file.length) {
    throw new ImageContainerError('The WebP RIFF container is truncated.');
  }
  const chunks: WebpChunk[] = [];
  let at = WEBP_HEADER_BYTES;
  while (at < containerEnd) {
    if (at + WEBP_CHUNK_HEADER_BYTES > containerEnd) {
      throw new ImageContainerError('The WebP chunk header is cut short.');
    }
    if (chunks.length >= MAX_WEBP_CHUNKS) {
      throw new ImageContainerError('The WebP container exceeds the chunk limit.');
    }
    const type = file.toString('latin1', at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const payloadStart = at + WEBP_CHUNK_HEADER_BYTES;
    const payloadEnd = payloadStart + size;
    const paddedEnd = payloadEnd + (size & 1);
    if (payloadEnd > containerEnd || paddedEnd > containerEnd) {
      throw new ImageContainerError('The WebP chunk payload extends beyond the RIFF container.');
    }
    chunks.push({ type, data: file.subarray(payloadStart, payloadEnd) });
    at = paddedEnd;
  }
  if (chunks.length === 0) {
    throw new ImageContainerError('The WebP container has no image chunks.');
  }
  return chunks;
}

function webpGeometry(chunks: readonly WebpChunk[]): { flags: number; widthMinusOne: number; heightMinusOne: number } {
  const hasBitstream = chunks.some((c) => c.type === 'VP8 ' || c.type === 'VP8L' || c.type === 'ANMF');
  if (!hasBitstream) {
    throw new ImageContainerError('The WebP container has no image bitstream.');
  }
  const hasIccp = chunks.some((c) => c.type === 'ICCP');
  const hasAlphaChunk = chunks.some((c) => c.type === 'ALPH');
  const hasAnimChunk = chunks.some((c) => c.type === 'ANIM' || c.type === 'ANMF');

  const vp8x = chunks[0]?.type === 'VP8X' ? chunks[0] : undefined;
  if (vp8x) {
    if (vp8x.data.length !== WEBP_VP8X_BYTES) {
      throw new ImageContainerError('The WebP VP8X header has an invalid length.');
    }
    const widthMinusOne = vp8x.data[4] | (vp8x.data[5] << 8) | (vp8x.data[6] << 16);
    const heightMinusOne = vp8x.data[7] | (vp8x.data[8] << 8) | (vp8x.data[9] << 16);
    const flags = vp8x.data[0] | (hasIccp ? WEBP_FLAG_ICCP : 0) | (hasAlphaChunk ? WEBP_FLAG_ALPHA : 0) | (hasAnimChunk ? WEBP_FLAG_ANIM : 0);
    return { flags, widthMinusOne, heightMinusOne };
  }

  for (const chunk of chunks) {
    if (chunk.type === 'VP8 ') {
      const d = chunk.data;
      if (d.length < 10 || (d[0] & 1) !== 0 || d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a) {
        throw new ImageContainerError('The WebP VP8 keyframe header is invalid.');
      }
      const width = d.readUInt16LE(6) & 0x3fff;
      const height = d.readUInt16LE(8) & 0x3fff;
      if (width < 1 || height < 1) throw new ImageContainerError('The WebP dimensions are zero.');
      return {
        flags: (hasIccp ? WEBP_FLAG_ICCP : 0) | (hasAlphaChunk ? WEBP_FLAG_ALPHA : 0) | (hasAnimChunk ? WEBP_FLAG_ANIM : 0),
        widthMinusOne: width - 1,
        heightMinusOne: height - 1,
      };
    }
    if (chunk.type === 'VP8L') {
      const d = chunk.data;
      if (d.length < 5 || d[0] !== 0x2f) {
        throw new ImageContainerError('The WebP VP8L header is invalid.');
      }
      const bits = d.readUInt32LE(1);
      const width = 1 + (bits & 0x3fff);
      const height = 1 + ((bits >>> 14) & 0x3fff);
      const hasAlpha = ((bits >>> 28) & 1) === 1;
      return {
        flags:
          (hasIccp ? WEBP_FLAG_ICCP : 0) |
          (hasAlpha || hasAlphaChunk ? WEBP_FLAG_ALPHA : 0) |
          (hasAnimChunk ? WEBP_FLAG_ANIM : 0),
        widthMinusOne: width - 1,
        heightMinusOne: height - 1,
      };
    }
  }
  throw new ImageContainerError('The WebP container is missing a VP8, VP8L, or VP8X header.');
}

function buildWebpChunk(type: string, data: Buffer): Buffer {
  const pad = data.length & 1;
  const out = Buffer.alloc(WEBP_CHUNK_HEADER_BYTES + data.length + pad);
  out.write(type, 0, 'latin1');
  out.writeUInt32LE(data.length, 4);
  data.copy(out, WEBP_CHUNK_HEADER_BYTES);
  return out;
}

/** Rewrites WebP EXIF and XMP chunks losslessly, upgrading simple VP8/VP8L to VP8X when needed. */
function withWebpBlocks(file: Buffer, blocks: Partial<{ exif: Buffer; xmp: Buffer }>): Buffer {
  const chunks = webpChunks(file);
  const geometry = webpGeometry(chunks);
  const existingExif = chunks.find((c) => c.type === 'EXIF')?.data;
  const existingXmp = chunks.find((c) => c.type === 'XMP ')?.data;
  const finalExif = blocks.exif ?? existingExif;
  const finalXmp = blocks.xmp ?? existingXmp;

  const vp8xPayload = Buffer.alloc(WEBP_VP8X_BYTES);
  vp8xPayload[0] =
    (geometry.flags & ~(WEBP_FLAG_EXIF | WEBP_FLAG_XMP)) |
    (finalExif ? WEBP_FLAG_EXIF : 0) |
    (finalXmp ? WEBP_FLAG_XMP : 0);
  vp8xPayload[4] = geometry.widthMinusOne & 0xff;
  vp8xPayload[5] = (geometry.widthMinusOne >>> 8) & 0xff;
  vp8xPayload[6] = (geometry.widthMinusOne >>> 16) & 0xff;
  vp8xPayload[7] = geometry.heightMinusOne & 0xff;
  vp8xPayload[8] = (geometry.heightMinusOne >>> 8) & 0xff;
  vp8xPayload[9] = (geometry.heightMinusOne >>> 16) & 0xff;

  const iccpChunks = chunks.filter((c) => c.type === 'ICCP');
  const bodyChunks = chunks.filter((c) => c.type !== 'VP8X' && c.type !== 'ICCP' && c.type !== 'EXIF' && c.type !== 'XMP ');
  const parts: Buffer[] = [
    WEBP_SIGNATURE,
    buildWebpChunk('VP8X', vp8xPayload),
    ...iccpChunks.map((c) => buildWebpChunk(c.type, c.data)),
    ...bodyChunks.map((c) => buildWebpChunk(c.type, c.data)),
  ];
  if (finalExif) parts.push(buildWebpChunk('EXIF', finalExif));
  if (finalXmp) parts.push(buildWebpChunk('XMP ', finalXmp));

  const body = Buffer.concat(parts);
  const riffHead = Buffer.alloc(8);
  WEBP_RIFF.copy(riffHead, 0);
  riffHead.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHead, body]);
}

/** The file with the EXIF block and/or the XMP packet given replacing (or added to) the ones it has. */
export function withEmbeddedBlocks(file: Buffer, container: 'jpeg' | 'png' | 'webp', blocks: Partial<{ exif: Buffer; xmp: Buffer }>): Buffer {
  if (container === 'jpeg') return withJpegBlocks(file, blocks);
  if (container === 'webp') return withWebpBlocks(file, blocks);
  return withPngBlocks(file, blocks);
}

/**
 * Strips EXIF, XMP, IPTC/Photoshop (APP13), Picture Info (APP12), COM, and non-ICC APP2 segments from a JPEG
 * without touching the compressed scan or ICC profiles (ITU-T T.81 / ExifTool ICC preservation rules).
 */
function stripJpegMetadataBlocks(file: Buffer): Buffer {
  if (file.length < MARKER_BYTES || !file.subarray(0, MARKER_BYTES).equals(JPEG_SOI)) {
    throw new ImageContainerError('The file is not a JPEG.');
  }
  const pieces: Buffer[] = [file.subarray(0, MARKER_BYTES)];
  let at = MARKER_BYTES;
  let segmentCount = 0;
  let sawSos = false;

  while (at + MARKER_BYTES <= file.length) {
    if (file[at] !== JPEG_MARKER_PREFIX) {
      throw new ImageContainerError('The JPEG has bytes between its segments.');
    }
    let markerAt = at + 1;
    while (markerAt < file.length && file[markerAt] === JPEG_MARKER_PREFIX) {
      markerAt += 1;
    }
    if (markerAt >= file.length) {
      throw new ImageContainerError('The JPEG is cut short.');
    }
    const marker = file[markerAt];
    if (marker === JPEG_SOS) {
      if (markerAt + 1 + LENGTH_BYTES > file.length) {
        throw new ImageContainerError('The JPEG SOS header is cut short.');
      }
      const sosLen = file.readUInt16BE(markerAt + 1);
      if (sosLen < LENGTH_BYTES || markerAt + 1 + sosLen >= file.length) {
        throw new ImageContainerError('The JPEG has no image scan data.');
      }
      pieces.push(file.subarray(at));
      sawSos = true;
      break;
    }
    if (marker === JPEG_EOI) {
      throw new ImageContainerError('The JPEG ends before an image scan.');
    }
    if (STANDALONE_MARKERS.has(marker)) {
      pieces.push(file.subarray(at, markerAt + 1));
      at = markerAt + 1;
      continue;
    }
    if (markerAt + 1 + LENGTH_BYTES > file.length) {
      throw new ImageContainerError('The JPEG is cut short.');
    }
    const length = file.readUInt16BE(markerAt + 1);
    const end = markerAt + 1 + length;
    if (length < LENGTH_BYTES || end > file.length) {
      throw new ImageContainerError('The JPEG is cut short.');
    }
    segmentCount += 1;
    if (segmentCount > MAX_JPEG_SEGMENTS) {
      throw new ImageContainerError('The JPEG exceeds the segment limit.');
    }
    const payload = file.subarray(markerAt + 1 + LENGTH_BYTES, end);
    const stripApp2 = marker === JPEG_APP2 && !startsWith(payload, ICC_PROFILE_SIGNATURE);
    if (!JPEG_STRIP_MARKERS.has(marker) && !stripApp2) {
      pieces.push(file.subarray(at, end));
    }
    at = end;
  }

  if (!sawSos) {
    throw new ImageContainerError('The JPEG is cut short before the image scan.');
  }
  return Buffer.concat(pieces);
}

/**
 * Strips eXIf, tEXt, zTXt, iTXt, and tIME chunks from a PNG while preserving IHDR, iCCP, sRGB, gAMA, cHRM,
 * pHYs, animation chunks, IDAT pixel payloads, and IEND verbatim.
 */
function stripPngMetadataBlocks(file: Buffer): Buffer {
  const chunks = pngChunks(file);
  if (chunks[0]?.type !== PNG_HEADER) {
    throw new ImageContainerError('The PNG does not start with its header chunk.');
  }
  const last = chunks[chunks.length - 1];
  if (last?.type !== PNG_END) {
    throw new ImageContainerError('The PNG is cut short before its end chunk.');
  }
  if (!chunks.some((chunk) => chunk.type === PNG_DATA)) {
    throw new ImageContainerError('The PNG has no image data.');
  }
  const pieces: Buffer[] = [file.subarray(0, PNG_SIGNATURE.length)];
  for (const chunk of chunks) {
    if (!PNG_STRIP_CHUNKS.has(chunk.type)) {
      pieces.push(file.subarray(chunk.start, chunk.end));
    }
  }
  return Buffer.concat(pieces);
}

/**
 * Strips EXIF and XMP chunks from a WebP RIFF container, updates VP8X flags (or simplifies back to VP8/VP8L
 * when no extended feature remains) and RIFF size, and preserves ICCP, ALPH, and ANIM verbatim (RFC 9649).
 */
function stripWebpMetadataBlocks(file: Buffer): Buffer {
  const chunks = webpChunks(file);
  const geometry = webpGeometry(chunks);
  const remainingFlags = geometry.flags & ~(WEBP_FLAG_EXIF | WEBP_FLAG_XMP);
  const keptChunks = chunks.filter((chunk) => chunk.type !== 'VP8X' && chunk.type !== 'EXIF' && chunk.type !== 'XMP ');

  const parts: Buffer[] = [WEBP_SIGNATURE];
  const isSimpleBitstream =
    remainingFlags === 0 &&
    keptChunks.length === 1 &&
    (keptChunks[0].type === 'VP8 ' || keptChunks[0].type === 'VP8L');

  if (isSimpleBitstream) {
    parts.push(buildWebpChunk(keptChunks[0].type, keptChunks[0].data));
  } else {
    const vp8xPayload = Buffer.alloc(WEBP_VP8X_BYTES);
    vp8xPayload[0] = remainingFlags;
    vp8xPayload[4] = geometry.widthMinusOne & 0xff;
    vp8xPayload[5] = (geometry.widthMinusOne >>> 8) & 0xff;
    vp8xPayload[6] = (geometry.widthMinusOne >>> 16) & 0xff;
    vp8xPayload[7] = geometry.heightMinusOne & 0xff;
    vp8xPayload[8] = (geometry.heightMinusOne >>> 8) & 0xff;
    vp8xPayload[9] = (geometry.heightMinusOne >>> 16) & 0xff;
    parts.push(buildWebpChunk('VP8X', vp8xPayload));

    const iccpChunks = keptChunks.filter((chunk) => chunk.type === 'ICCP');
    const bodyChunks = keptChunks.filter((chunk) => chunk.type !== 'ICCP');
    for (const chunk of iccpChunks) parts.push(buildWebpChunk(chunk.type, chunk.data));
    for (const chunk of bodyChunks) parts.push(buildWebpChunk(chunk.type, chunk.data));
  }

  const body = Buffer.concat(parts);
  const riffHead = Buffer.alloc(8);
  WEBP_RIFF.copy(riffHead, 0);
  riffHead.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHead, body]);
}

/**
 * Losslessly strips EXIF, XMP, and text/comment/IPTC metadata blocks from a JPEG, PNG, or WebP container
 * without decoding or re-encoding pixel data, keeping ICC profiles and exact pixels untouched.
 */
export function stripImageMetadataBlocks(file: Buffer, container: 'jpeg' | 'png' | 'webp'): Buffer {
  if (container === 'jpeg') return stripJpegMetadataBlocks(file);
  if (container === 'webp') return stripWebpMetadataBlocks(file);
  return stripPngMetadataBlocks(file);
}
