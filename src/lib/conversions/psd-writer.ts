import os from 'node:os';
import { ConversionFailedError, PayloadLimitError, UnsupportedOptionError } from '../types';
import { getCpuPool, runCpuTask } from '../workers/cpu-pool';

/**
 * Flat Adobe Photoshop (PSD, version 1) writer, after "Adobe Photoshop File Formats Specification".
 *
 * Layout: file header, empty colour-mode data, image resources (resolution 1005, ICC profile 1039), layer and mask
 * information, then the merged image as planar PackBits channels. A picture with alpha carries one layer whose
 * negative layer count tells readers that the first extra channel of the merged image is transparency; a picture
 * without alpha has an empty layer section.
 */

/** A PSD (version 1) holds 1 to 30000 pixels per side. */
export const PSD_MAX_SIDE = 30_000;
/** Maximum raw interleaved sample bytes accepted in process (1 GiB, covering 100 MP 16-bit RGBA while bounding PSD v1 32-bit sections). */
export const PSD_MAX_RAW_BYTES = 1024 * 1024 * 1024;
const PSD_MAX_OUTPUT_BYTES = 0x7fff_ff00;

const PSD_HEADER_BYTES = 26;
const PSD_VERSION = 1;
const PSD_COLOR_MODE_RGB = 3;
const PSD_COMPRESSION_RAW = 0;
const PSD_COMPRESSION_RLE = 1;
const PACKBITS_MAX_RUN = 128;
const PACKBITS_MAX_LITERAL = 128;
const PACKBITS_WORST_CASE_RATIO = 2;
const BYTE_MAX = 255;
const U16_MAX = 65_535;
const BYTES_PER_U16 = 2;
const BYTES_PER_U32 = 4;
const PSD_PAD_TO = 4;
const FIXED_16_16_ONE = 0x10000;
/** Image resource ids: ResolutionInfo and the embedded ICC profile. */
const RESOURCE_RESOLUTION_INFO = 1005;
const RESOURCE_ICC_PROFILE = 1039;
const RESOLUTION_UNIT_PIXELS_PER_INCH = 1;
const RESOLUTION_UNIT_INCHES = 1;
const RESOLUTION_INFO_BYTES = 16;
const DEFAULT_DENSITY_PPI = 72;
/** Largest ICC profile this writer embeds; an image resource block length is a 32-bit field. */
export const PSD_ICC_MAX_BYTES = 16 * 1024 * 1024;
/** Layer channel ids: the layer's own transparency, then the colour channels. */
const LAYER_CHANNEL_TRANSPARENCY = -1;
const LAYER_NAME = 'Layer 1';
const LAYER_OPACITY_OPAQUE = 255;
const PSD_STREAM_TARGET_STRIP_BYTES = 16 * 1024 * 1024;
const PSD_STREAM_MAX_WAVES = 4;
const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

export type PsdDepth = 8 | 16;
export type PsdChannels = 3 | 4;

export interface PsdPicture {
  width: number;
  height: number;
  /** 3 for RGB, 4 for RGB plus alpha. */
  channels: PsdChannels;
  depth: PsdDepth;
  /**
   * Interleaved, row-major, top row first. 8-bit samples are bytes; 16-bit samples are native-endian
   * (little-endian) unsigned shorts, the layout libvips raw output uses.
   */
  samples: Uint8Array;
  icc?: Uint8Array;
  densityPpi?: number;
}

export function assertPsdTargetDimensions(
  width: number,
  height: number,
  channels: PsdChannels,
  depth: PsdDepth
): number {
  if (width > PSD_MAX_SIDE || height > PSD_MAX_SIDE) {
    throw new UnsupportedOptionError(
      `A PSD file holds at most ${PSD_MAX_SIDE} pixels on a side; the picture is ${width} x ${height}. Use a smaller size; PSB output is not supported.`
    );
  }
  const expected = width * height * channels * (depth / 8);
  if (expected > PSD_MAX_RAW_BYTES) {
    throw new PayloadLimitError(
      `PSD encoding requires ${expected} bytes of raw pixels (${width} x ${height}), exceeding the ${PSD_MAX_RAW_BYTES}-byte in-process limit.`
    );
  }
  return expected;
}

function assertPicture(picture: PsdPicture): void {
  const { width, height, channels, depth } = picture;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ConversionFailedError(`PSD encoding needs a positive integer size; the picture is ${width} x ${height}.`);
  }
  if (channels !== 3 && channels !== 4) {
    throw new ConversionFailedError(`PSD encoding needs 3 or 4 channels; the picture has ${channels}.`);
  }
  if (depth !== 8 && depth !== 16) {
    throw new ConversionFailedError(`PSD encoding supports 8 and 16 bits per channel; the picture has ${depth}.`);
  }
  const expected = assertPsdTargetDimensions(width, height, channels, depth);
  if (picture.samples.length !== expected) {
    throw new ConversionFailedError(`PSD encoding needs ${expected} bytes of pixels, got ${picture.samples.length}.`);
  }
  if (picture.icc && picture.icc.length > PSD_ICC_MAX_BYTES) {
    throw new ConversionFailedError(`The ICC profile is ${picture.icc.length} bytes; a PSD embeds at most ${PSD_ICC_MAX_BYTES}.`);
  }
}

/**
 * Worst-case PackBits size of a row of `length` bytes. A literal run is cut before every pair of equal bytes, so
 * the densest case is one single byte then one pair (3 bytes become 4); 2 bytes per input byte covers it.
 */
function packBitsBound(length: number): number {
  return PACKBITS_WORST_CASE_RATIO * length + 1;
}

/**
 * Encodes `row` as PackBits into `out` and returns the byte count written. A run of 2 or more equal bytes is
 * `257 - run` followed by the byte; other bytes are copied as literal runs of up to 128 (count byte `n - 1`).
 */
function packBitsRow(row: Uint8Array, out: Uint8Array, outOffset = 0): number {
  let written = outOffset;
  let i = 0;
  const length = row.length;
  while (i < length) {
    const first = row[i];
    if (i + 1 < length && row[i + 1] === first) {
      let run = 2;
      const maxRun = Math.min(PACKBITS_MAX_RUN, length - i);
      while (run < maxRun && row[i + run] === first) run += 1;
      out[written++] = 257 - run;
      out[written++] = first;
      i += run;
      continue;
    }
    const start = i;
    i += 1;
    const maxEnd = Math.min(length, start + PACKBITS_MAX_LITERAL);
    while (i < maxEnd && !(i + 1 < length && row[i] === row[i + 1])) i += 1;
    const count = i - start;
    out[written++] = count - 1;
    if (count <= 16) {
      for (let k = start; k < i; k += 1) out[written++] = row[k];
    } else {
      out.set(row.subarray(start, i), written);
      written += count;
    }
  }
  return written - outOffset;
}

interface RowDeinterleaveCtx {
  readonly source: Uint8Array;
  readonly srcU16: Uint16Array | null;
  readonly rowBuf: Uint8Array;
  readonly rowU16: Uint16Array | null;
  readonly width: number;
  readonly channels: PsdChannels;
  readonly depth: PsdDepth;
  readonly channel: number;
}

/** Deinterleaves one scanline of `ctx.channel` from interleaved `ctx.source` into `ctx.rowBuf` (big-endian for 16-bit). */
function deinterleaveChannelRow(ctx: RowDeinterleaveCtx, rowPixelOffset: number): void {
  const { source, srcU16, rowBuf, rowU16, width, channels, depth, channel } = ctx;
  if (depth === 8) {
    let s = rowPixelOffset * channels + channel;
    for (let x = 0; x < width; x += 1, s += channels) rowBuf[x] = source[s];
    return;
  }
  if (srcU16 !== null && rowU16 !== null && IS_LITTLE_ENDIAN) {
    let s = rowPixelOffset * channels + channel;
    for (let x = 0; x < width; x += 1, s += channels) {
      const v = srcU16[s];
      rowU16[x] = ((v & 0xff) << 8) | (v >>> 8);
    }
    return;
  }
  let at = (rowPixelOffset * channels + channel) * BYTES_PER_U16;
  const step = channels * BYTES_PER_U16;
  for (let x = 0, d = 0; x < width; x += 1, at += step, d += BYTES_PER_U16) {
    rowBuf[d] = source[at + 1];
    rowBuf[d + 1] = source[at];
  }
}

/** Big-endian planes of one channel, rows stacked: plane byte (y, x*bytesPerSample + k). */
function channelPlane(source: Uint8Array, width: number, height: number, channels: PsdChannels, depth: PsdDepth, channel: number): Uint8Array {
  const bytesPerSample = depth / 8;
  const rowBytes = width * bytesPerSample;
  const plane = new Uint8Array(height * rowBytes);
  const srcU16 =
    depth === 16 && (source.byteOffset & 1) === 0
      ? new Uint16Array(source.buffer, source.byteOffset, source.byteLength >>> 1)
      : null;
  const planeU16 = depth === 16 ? new Uint16Array(plane.buffer, plane.byteOffset, plane.byteLength >>> 1) : null;
  for (let y = 0; y < height; y += 1) {
    const rowBuf = plane.subarray(y * rowBytes, (y + 1) * rowBytes);
    const rowU16 = planeU16 !== null ? planeU16.subarray(y * width, (y + 1) * width) : null;
    deinterleaveChannelRow({ source, srcU16, rowBuf, rowU16, width, channels, depth, channel }, y * width);
  }
  return plane;
}

/**
 * The merged image of a picture with alpha is stored premultiplied against white, as Photoshop writes it, so a
 * reader that ignores transparency still shows the picture on a white page.
 */
function blendAgainstWhite(samples: Uint8Array, width: number, height: number, depth: PsdDepth): Uint8Array {
  const out = new Uint8Array(samples.length);
  const pixels = width * height;
  if (depth === 8) {
    for (let p = 0; p < pixels; p += 1) {
      const at = p * 4;
      const alpha = samples[at + 3];
      const invAlpha = BYTE_MAX - alpha;
      out[at] = Math.round((samples[at] * alpha + BYTE_MAX * invAlpha) / BYTE_MAX);
      out[at + 1] = Math.round((samples[at + 1] * alpha + BYTE_MAX * invAlpha) / BYTE_MAX);
      out[at + 2] = Math.round((samples[at + 2] * alpha + BYTE_MAX * invAlpha) / BYTE_MAX);
      out[at + 3] = alpha;
    }
    return out;
  }
  if ((samples.byteOffset & 1) === 0 && IS_LITTLE_ENDIAN) {
    const srcU16 = new Uint16Array(samples.buffer, samples.byteOffset, samples.byteLength >>> 1);
    const dstU16 = new Uint16Array(out.buffer, out.byteOffset, out.byteLength >>> 1);
    for (let p = 0; p < pixels; p += 1) {
      const at = p * 4;
      const alpha = srcU16[at + 3];
      const white = U16_MAX * (U16_MAX - alpha);
      dstU16[at] = Math.round((srcU16[at] * alpha + white) / U16_MAX);
      dstU16[at + 1] = Math.round((srcU16[at + 1] * alpha + white) / U16_MAX);
      dstU16[at + 2] = Math.round((srcU16[at + 2] * alpha + white) / U16_MAX);
      dstU16[at + 3] = alpha;
    }
    return out;
  }
  const view = new DataView(samples.buffer, samples.byteOffset, samples.byteLength);
  const target = new DataView(out.buffer);
  for (let p = 0; p < pixels; p += 1) {
    const at = p * 4 * BYTES_PER_U16;
    const alpha = view.getUint16(at + 3 * BYTES_PER_U16, true);
    for (let c = 0; c < 3; c += 1) {
      const value = view.getUint16(at + c * BYTES_PER_U16, true);
      target.setUint16(at + c * BYTES_PER_U16, Math.round((value * alpha + U16_MAX * (U16_MAX - alpha)) / U16_MAX), true);
    }
    target.setUint16(at + 3 * BYTES_PER_U16, alpha, true);
  }
  return out;
}

interface PackedChannel {
  compression: typeof PSD_COMPRESSION_RAW | typeof PSD_COMPRESSION_RLE;
  /** Per-row byte counts (2 bytes each) when RLE-compressed; empty when raw. */
  counts: Buffer;
  rows: Buffer;
  /** Populated only when RLE fell back to raw (row > 65,535 bytes); avoids holding full uncompressed planes for RLE channels. */
  rawPlane?: Buffer;
}

/**
 * Row-fused deinterleave + big-endian byte-swap + PackBits compression for one channel: keeps only a single scanline
 * buffer (~14 KB for 7216 px 16-bit) in L1 cache and avoids allocating a full-channel planar copy unless a scanline
 * expands past the uint16 PackBits row-count ceiling.
 */
function packChannelFromInterleaved(
  source: Uint8Array,
  width: number,
  height: number,
  channels: PsdChannels,
  depth: PsdDepth,
  channel: number
): PackedChannel {
  const bytesPerSample = depth / 8;
  const rowBytes = width * bytesPerSample;
  const rowBound = packBitsBound(rowBytes);
  const counts = Buffer.alloc(height * BYTES_PER_U16);
  const rowBuf = new Uint8Array(rowBytes);
  const rowU16 = depth === 16 ? new Uint16Array(rowBuf.buffer, rowBuf.byteOffset, width) : null;
  const srcU16 =
    depth === 16 && (source.byteOffset & 1) === 0
      ? new Uint16Array(source.buffer, source.byteOffset, source.byteLength >>> 1)
      : null;
  const rowCtx: RowDeinterleaveCtx = { source, srcU16, rowBuf, rowU16, width, channels, depth, channel };

  // Reserve ~2% literal-header headroom so noisy 16-bit photographic rows finish without reallocating.
  let out = new Uint8Array(Math.max(rowBound, Math.ceil(height * rowBytes * 1.02) + rowBound));
  let totalWritten = 0;
  for (let y = 0; y < height; y += 1) {
    if (totalWritten + rowBound > out.length) {
      let nextCap = Math.ceil(out.length * 1.25);
      while (nextCap < totalWritten + rowBound) nextCap = Math.ceil(nextCap * 1.25);
      const next = new Uint8Array(nextCap);
      next.set(out.subarray(0, totalWritten));
      out = next;
    }
    deinterleaveChannelRow(rowCtx, y * width);
    const written = packBitsRow(rowBuf, out, totalWritten);
    if (written > U16_MAX) {
      // PSD v1 stores RLE scanline byte counts as uint16; fall back to spec compression 0 (Raw Data) when a 16-bit row expands past 65,535 bytes.
      const plane = channelPlane(source, width, height, channels, depth, channel);
      const rawPlane = Buffer.from(plane.buffer, plane.byteOffset, plane.byteLength);
      return { compression: PSD_COMPRESSION_RAW, counts: Buffer.alloc(0), rows: rawPlane, rawPlane };
    }
    counts.writeUInt16BE(written, y * BYTES_PER_U16);
    totalWritten += written;
  }
  return {
    compression: PSD_COMPRESSION_RLE,
    counts,
    rows: Buffer.from(out.buffer, out.byteOffset, totalWritten),
  };
}

/** Payload processed on a CPU worker thread: one horizontal strip of interleaved pixels. */
export interface PsdStripPayload {
  width: number;
  height: number;
  channels: PsdChannels;
  depth: PsdDepth;
  samples: Uint8Array;
}

/** Per-channel PackBits output for one horizontal strip (merged channels, plus unblended layer channels when RGBA). */
export interface PsdStripResult {
  mergedRawFallback: boolean;
  mergedCounts: Uint8Array[];
  mergedRows: Uint8Array[];
  layerRawFallback: boolean;
  layerCounts?: Uint8Array[];
  layerRows?: Uint8Array[];
}

function ownedSlice(buf: Buffer): Uint8Array {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, 0, buf.byteLength);
  }
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

/** Encodes one horizontal strip of a PSD on a worker thread (all channels, row-fused L1 deinterleave + PackBits). */
export function encodePsdStrip(payload: PsdStripPayload): PsdStripResult {
  const { width, height, channels, depth, samples } = payload;
  const mergedSource = channels === 4 ? blendAgainstWhite(samples, width, height, depth) : samples;
  const mergedCounts: Uint8Array[] = [];
  const mergedRows: Uint8Array[] = [];
  let mergedRawFallback = false;
  for (let c = 0; c < channels; c += 1) {
    const packed = packChannelFromInterleaved(mergedSource, width, height, channels, depth, c);
    if (packed.compression === PSD_COMPRESSION_RAW) {
      mergedRawFallback = true;
      break;
    }
    mergedCounts.push(ownedSlice(packed.counts));
    mergedRows.push(ownedSlice(packed.rows));
  }
  if (mergedRawFallback) {
    mergedCounts.length = 0;
    mergedRows.length = 0;
    for (let c = 0; c < channels; c += 1) {
      mergedRows.push(channelPlane(mergedSource, width, height, channels, depth, c));
    }
  }

  if (channels !== 4) {
    return { mergedRawFallback, mergedCounts, mergedRows, layerRawFallback: false };
  }

  // Layer channel order: transparency (-1 -> index 3), then red (0), green (1), blue (2).
  const layerOrder = [3, 0, 1, 2];
  const layerCounts: Uint8Array[] = [];
  const layerRows: Uint8Array[] = [];
  let layerRawFallback = false;
  for (const idx of layerOrder) {
    const packed = packChannelFromInterleaved(samples, width, height, channels, depth, idx);
    if (packed.compression === PSD_COMPRESSION_RAW) {
      layerRawFallback = true;
      layerCounts.push(new Uint8Array(0));
      layerRows.push(ownedSlice(packed.rawPlane ?? packed.rows));
    } else {
      layerCounts.push(ownedSlice(packed.counts));
      layerRows.push(ownedSlice(packed.rows));
    }
  }
  return { mergedRawFallback, mergedCounts, mergedRows, layerRawFallback, layerCounts, layerRows };
}

function u16(value: number): Buffer {
  const b = Buffer.alloc(BYTES_PER_U16);
  b.writeUInt16BE(value, 0);
  return b;
}

function u32(value: number): Buffer {
  const b = Buffer.alloc(BYTES_PER_U32);
  b.writeUInt32BE(value, 0);
  return b;
}

function padTo(buffer: Buffer, multiple: number): Buffer {
  const remainder = buffer.length % multiple;
  return remainder === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(multiple - remainder)]);
}

function resourceBlock(id: number, data: Buffer): Buffer {
  // '8BIM', id, empty Pascal name padded to even (2 bytes), data length, data padded to even.
  return Buffer.concat([Buffer.from('8BIM', 'ascii'), u16(id), Buffer.alloc(2), u32(data.length), padTo(data, 2)]);
}

function fixed16(value: number): Buffer {
  return u32(Math.round(value * FIXED_16_16_ONE));
}

function imageResources(picture: PsdPicture): Buffer {
  const density = picture.densityPpi && picture.densityPpi > 0 ? picture.densityPpi : DEFAULT_DENSITY_PPI;
  const resolution = Buffer.concat([
    fixed16(density), u16(RESOLUTION_UNIT_PIXELS_PER_INCH), u16(RESOLUTION_UNIT_INCHES),
    fixed16(density), u16(RESOLUTION_UNIT_PIXELS_PER_INCH), u16(RESOLUTION_UNIT_INCHES),
  ]);
  const blocks = [resourceBlock(RESOURCE_RESOLUTION_INFO, resolution)];
  if (picture.icc && picture.icc.length > 0) blocks.push(resourceBlock(RESOURCE_ICC_PROFILE, Buffer.from(picture.icc)));
  const body = Buffer.concat(blocks);
  return Buffer.concat([u32(body.length), body]);
}

function buildLayerInfoFromChannelData(
  width: number,
  height: number,
  channelData: readonly Buffer[]
): Buffer {
  const orderIds = [LAYER_CHANNEL_TRANSPARENCY, 0, 1, 2];
  const rect = Buffer.alloc(4 * BYTES_PER_U32);
  rect.writeInt32BE(0, 0);
  rect.writeInt32BE(0, 4);
  rect.writeInt32BE(height, 8);
  rect.writeInt32BE(width, 12);
  const channelInfos = orderIds.map((id, i) => {
    const info = Buffer.alloc(BYTES_PER_U16 + BYTES_PER_U32);
    info.writeInt16BE(id, 0);
    info.writeUInt32BE(channelData[i].length, BYTES_PER_U16);
    return info;
  });
  const nameBytes = padTo(Buffer.concat([Buffer.from([LAYER_NAME.length]), Buffer.from(LAYER_NAME, 'ascii')]), PSD_PAD_TO);
  const extra = Buffer.concat([u32(0), u32(0), nameBytes]); // no layer mask, no blending ranges, the name
  const record = Buffer.concat([
    rect,
    u16(orderIds.length),
    ...channelInfos,
    Buffer.from('8BIMnorm', 'ascii'),
    Buffer.from([LAYER_OPACITY_OPAQUE, 0, 0, 0]), // opacity, clipping, flags (visible), filler
    u32(extra.length),
    extra,
  ]);
  const count = Buffer.alloc(BYTES_PER_U16);
  count.writeInt16BE(-1, 0); // negative: the first extra channel of the merged image is transparency
  return Buffer.concat([count, record, ...channelData]);
}

function wrapLayerAndMaskSection(channels: PsdChannels, depth: PsdDepth, body: Buffer | null): Buffer {
  if (channels === 3 || body === null) {
    return Buffer.concat([u32(2 * BYTES_PER_U32), u32(0), u32(0)]);
  }
  if (depth === 8) {
    const layerInfo = padTo(body, PSD_PAD_TO);
    const inner = Buffer.concat([u32(layerInfo.length), layerInfo, u32(0)]);
    return Buffer.concat([u32(inner.length), inner]);
  }
  const padded = padTo(body, PSD_PAD_TO);
  const block = Buffer.concat([Buffer.from('8BIMLr16', 'ascii'), u32(padded.length), padded]);
  const inner = Buffer.concat([u32(0), u32(0), block]);
  return Buffer.concat([u32(inner.length), inner]);
}

/** Layer count, the single layer record and its RLE channel data: the body of "layer info". */
function layerInfoBody(picture: PsdPicture): Buffer {
  const { width, height, channels, depth, samples } = picture;
  const order = [3, 0, 1, 2];
  const packed = order.map((index) => packChannelFromInterleaved(samples, width, height, channels, depth, index));
  const channelData = packed.map((p) => Buffer.concat([u16(p.compression), p.counts, p.rows]));
  return buildLayerInfoFromChannelData(width, height, channelData);
}

function psdHeader(width: number, height: number, channels: PsdChannels, depth: PsdDepth): Buffer {
  const header = Buffer.alloc(PSD_HEADER_BYTES);
  header.write('8BPS', 0, 4, 'ascii');
  header.writeUInt16BE(PSD_VERSION, 4);
  header.writeUInt16BE(channels, 12);
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(depth, 22);
  header.writeUInt16BE(PSD_COLOR_MODE_RGB, 24);
  return header;
}

function concatPsdParts(parts: readonly Buffer[]): Buffer {
  let totalBytes = 0;
  for (const part of parts) totalBytes += part.length;
  if (totalBytes > PSD_MAX_OUTPUT_BYTES) {
    throw new PayloadLimitError(`PSD output size (${totalBytes} bytes) exceeds the ${PSD_MAX_OUTPUT_BYTES}-byte buffer limit.`);
  }
  return Buffer.concat(parts, totalBytes);
}

/** Writes `picture` as a flat Photoshop file (version 1, RGB, 8 or 16 bits per channel, PackBits). */
export function encodePsd(picture: PsdPicture): Buffer {
  assertPicture(picture);
  const { width, height, channels, depth } = picture;
  const header = psdHeader(width, height, channels, depth);
  const merged = channels === 4 ? blendAgainstWhite(picture.samples, width, height, depth) : picture.samples;
  const packed: PackedChannel[] = [];
  for (let c = 0; c < channels; c += 1) {
    packed.push(packChannelFromInterleaved(merged, width, height, channels, depth, c));
  }
  const mergedRaw = packed.some((p) => p.compression === PSD_COMPRESSION_RAW);
  const imageDataParts: Buffer[] = mergedRaw
    ? packed.map((p, c) => {
        if (p.rawPlane) return p.rawPlane;
        const plane = channelPlane(merged, width, height, channels, depth, c);
        return Buffer.from(plane.buffer, plane.byteOffset, plane.byteLength);
      })
    : [...packed.map((p) => p.counts), ...packed.map((p) => p.rows)];

  return concatPsdParts([
    header,
    u32(0), // colour mode data
    imageResources(picture),
    wrapLayerAndMaskSection(channels, depth, channels === 4 ? layerInfoBody(picture) : null),
    u16(mergedRaw ? PSD_COMPRESSION_RAW : PSD_COMPRESSION_RLE),
    ...imageDataParts,
  ]);
}

export interface StreamedPsdInput {
  width: number;
  height: number;
  channels: PsdChannels;
  depth: PsdDepth;
  icc?: Uint8Array;
  densityPpi?: number;
  /** Reads `rowCount` contiguous interleaved rows starting at `firstRow`. */
  readStrip: (firstRow: number, rowCount: number) => Promise<Buffer>;
}

/**
 * Parallel strip-based PSD encoder on the CPU worker pool: reads horizontal strips in bounded waves, deinterleaves
 * and PackBits-compresses rows in L1 cache across worker threads, and assembles bit-identical PSD v1 output.
 */
export async function encodePsdStreamed(
  input: StreamedPsdInput,
  options: { signal?: AbortSignal } = {}
): Promise<Buffer> {
  const { width, height, channels, depth, icc, densityPpi, readStrip } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ConversionFailedError(`PSD encoding needs a positive integer size; the picture is ${width} x ${height}.`);
  }
  if (channels !== 3 && channels !== 4) {
    throw new ConversionFailedError(`PSD encoding needs 3 or 4 channels; the picture has ${channels}.`);
  }
  if (depth !== 8 && depth !== 16) {
    throw new ConversionFailedError(`PSD encoding supports 8 and 16 bits per channel; the picture has ${depth}.`);
  }
  assertPsdTargetDimensions(width, height, channels, depth);
  if (icc && icc.length > PSD_ICC_MAX_BYTES) {
    throw new ConversionFailedError(`The ICC profile is ${icc.length} bytes; a PSD embeds at most ${PSD_ICC_MAX_BYTES}.`);
  }

  const rowInterleavedBytes = width * channels * (depth / 8);
  const waveLimit = Math.max(1, Math.min(PSD_STREAM_MAX_WAVES, getCpuPool().threadLimit));
  const rowsPerStrip = Math.max(
    1,
    Math.min(Math.ceil(height / (waveLimit * 2)), Math.floor(PSD_STREAM_TARGET_STRIP_BYTES / Math.max(1, rowInterleavedBytes)))
  );
  const strips: Array<{ firstRow: number; rowCount: number }> = [];
  for (let firstRow = 0; firstRow < height; firstRow += rowsPerStrip) {
    strips.push({ firstRow, rowCount: Math.min(rowsPerStrip, height - firstRow) });
  }

  const stripResults: PsdStripResult[] = new Array(strips.length);
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    while (nextIdx < strips.length) {
      const idx = nextIdx++;
      options.signal?.throwIfAborted();
      const { firstRow, rowCount } = strips[idx];
      const stripBuf = await readStrip(firstRow, rowCount);
      const expectedBytes = rowCount * rowInterleavedBytes;
      if (stripBuf.length !== expectedBytes) {
        throw new ConversionFailedError(`PSD strip at row ${firstRow} needs ${expectedBytes} bytes, got ${stripBuf.length}.`);
      }
      const samples = ownedSlice(stripBuf);
      const payload: PsdStripPayload = { width, height: rowCount, channels, depth, samples };
      stripResults[idx] = await runCpuTask<PsdStripResult>('psdStrip', payload, {
        signal: options.signal,
        transfer: [samples.buffer as ArrayBuffer],
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(waveLimit, strips.length) }, () => worker()));

  // If any strip needed raw fallback, fall back cleanly to synchronous encodePsd on the full picture.
  if (stripResults.some((s) => s.mergedRawFallback || s.layerRawFallback)) {
    const full = await readStrip(0, height);
    return encodePsd({ width, height, channels, depth, samples: full, icc, densityPpi });
  }

  let layerBody: Buffer | null = null;
  if (channels === 4) {
    const layerChannelData: Buffer[] = [];
    for (let c = 0; c < 4; c += 1) {
      const parts: Buffer[] = [u16(PSD_COMPRESSION_RLE)];
      for (const s of stripResults) {
        const cnt = s.layerCounts![c];
        parts.push(Buffer.from(cnt.buffer, cnt.byteOffset, cnt.byteLength));
      }
      for (const s of stripResults) {
        const r = s.layerRows![c];
        parts.push(Buffer.from(r.buffer, r.byteOffset, r.byteLength));
      }
      layerChannelData.push(Buffer.concat(parts));
    }
    layerBody = buildLayerInfoFromChannelData(width, height, layerChannelData);
  }

  const mergedParts: Buffer[] = [];
  for (let c = 0; c < channels; c += 1) {
    for (const s of stripResults) {
      const cnt = s.mergedCounts[c];
      mergedParts.push(Buffer.from(cnt.buffer, cnt.byteOffset, cnt.byteLength));
    }
  }
  for (let c = 0; c < channels; c += 1) {
    for (const s of stripResults) {
      const r = s.mergedRows[c];
      mergedParts.push(Buffer.from(r.buffer, r.byteOffset, r.byteLength));
    }
  }

  return concatPsdParts([
    psdHeader(width, height, channels, depth),
    u32(0),
    imageResources({ width, height, channels, depth, samples: new Uint8Array(0), icc, densityPpi }),
    wrapLayerAndMaskSection(channels, depth, layerBody),
    u16(PSD_COMPRESSION_RLE),
    ...mergedParts,
  ]);
}
