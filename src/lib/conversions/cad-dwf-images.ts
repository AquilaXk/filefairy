import zlib from 'node:zlib';
import sharp from 'sharp';
import { reportConversionWarning } from './conversion-warnings';
import { DwfError } from './vendor/ezdwf/dwf-error';
import type { NormalizedImage } from './vendor/ezdwf/normalized';
import { decodeFaxRows, isFaxFormat } from './vendor/ezdwf/w2d-raster';

/**
 * The pictures of a DWF sheet as PNG: PNG and JPEG data as it is, the raw rows of the other encodings (`rgb`, `rgba`, `indexed`, `mapped`,
 * `bitonal_mapped`, top row first, as the ezdwf reader describes them) through the image library, and the CCITT Group 3 and 4 pictures as a PNG of one bit
 * for each pixel with the two colours of the record's colour map (entry 530): a picture of 5,274 x 7,874 pixels is 5 MB of rows, where the same rows as
 * RGBA would be 166 MB.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const RAW_LIMIT_PIXELS = 100_000_000;
const BLACK_ON_WHITE: Array<[number, number, number, number]> = [[255, 255, 255, 255], [0, 0, 0, 255]];
const OPAQUE = 255;
const PNG_IHDR_BYTES = 13;
const PNG_INDEXED_COLOUR = 3;

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  chunk.set(data, 8);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** The PNG of packed one-bit rows (most significant bit first) with a two-entry palette; a colour that is not opaque goes to the `tRNS` chunk. */
function bitonalPng(columns: number, rows: number, packed: Uint8Array, colors: ReadonlyArray<readonly number[]>): Buffer {
  const stride = Math.ceil(columns / 8);
  const scanlines = Buffer.alloc((stride + 1) * rows);
  for (let row = 0; row < rows; row += 1) scanlines.set(packed.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  const header = Buffer.alloc(PNG_IHDR_BYTES);
  header.writeUInt32BE(columns, 0);
  header.writeUInt32BE(rows, 4);
  header[8] = 1;
  header[9] = PNG_INDEXED_COLOUR;
  const palette = Buffer.from(colors.slice(0, 2).flatMap(([red, green, blue]) => [red, green, blue]));
  const chunks = [PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('PLTE', palette)];
  if (colors.slice(0, 2).some((color) => color[3] !== OPAQUE)) chunks.push(pngChunk('tRNS', Buffer.from(colors.slice(0, 2).map((color) => color[3]))));
  chunks.push(pngChunk('IDAT', zlib.deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function rawBuffer(image: NormalizedImage): { data: Buffer; channels: 1 | 3 | 4 } | null {
  const pixels = image.columns * image.rows;
  const data = Buffer.from(image.data);
  switch (image.format) {
    case 'rgb':
      return data.length === pixels * 3 ? { data, channels: 3 } : null;
    case 'rgba':
      return data.length === pixels * 4 ? { data, channels: 4 } : null;
    case 'indexed':
    case 'mapped': {
      if (data.length !== pixels || image.colorMap.length === 0) return null;
      const out = Buffer.alloc(pixels * 4);
      for (let index = 0; index < pixels; index += 1) {
        const color = image.colorMap[data[index]] ?? [0, 0, 0, 255];
        out.set(color, index * 4);
      }
      return { data: out, channels: 4 };
    }
    case 'bitonal_mapped': {
      const stride = Math.ceil(image.columns / 8);
      if (data.length !== stride * image.rows) return null;
      const colors = image.colorMap.length >= 2 ? image.colorMap : [[255, 255, 255, 255], [0, 0, 0, 255]];
      const out = Buffer.alloc(pixels * 4);
      for (let row = 0; row < image.rows; row += 1) {
        for (let column = 0; column < image.columns; column += 1) {
          const bit = (data[row * stride + (column >> 3)] >> (7 - (column & 7))) & 1;
          out.set(colors[bit], (row * image.columns + column) * 4);
        }
      }
      return { data: out, channels: 4 };
    }
    default:
      return null;
  }
}

/** Normalizes raster brush bytes (PNG/JPEG/TIFF/GIF/WebP) to a clean PNG buffer, or returns null when undecodable. */
export async function imageBytesToPng(data: Uint8Array): Promise<Buffer | null> {
  if (data.length === 0) return null;
  const bytes = Buffer.from(data);
  try {
    return await sharp(bytes, { limitInputPixels: RAW_LIMIT_PIXELS }).png().toBuffer();
  } catch {
    reportConversionWarning('An embedded XPS brush image could not be decoded and is omitted.');
    return null;
  }
}

/** The PNG of a picture of a sheet, or null (with a warning) when its encoding is not read. */
export async function imageToPng(image: NormalizedImage): Promise<Buffer | null> {
  const bytes = Buffer.from(image.data);
  try {
    if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return bytes;
    if (bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return await sharp(bytes).png().toBuffer();
    if (isFaxFormat(image.format)) {
      // The first two colours of the map by raw bit value, black on white when the record has no map (raster.rs of ezdwf).
      const colors = image.colorMap.length >= 2 ? image.colorMap : BLACK_ON_WHITE;
      return bitonalPng(image.columns, image.rows, decodeFaxRows(image.format, image.columns, image.rows, image.data), colors);
    }
    if (image.columns === 0 || image.rows === 0 || image.columns * image.rows > RAW_LIMIT_PIXELS) return null;
    const raw = rawBuffer(image);
    if (raw === null) {
      reportConversionWarning(`A picture of the sheet is stored as ${image.format} data, which is not drawn.`);
      return null;
    }
    return await sharp(raw.data, { raw: { width: image.columns, height: image.rows, channels: raw.channels } }).png().toBuffer();
  } catch (error) {
    const reason = error instanceof DwfError ? ` (${error.message})` : '';
    reportConversionWarning(`A picture of the sheet (${image.format}) could not be decoded and is not drawn${reason}.`);
    return null;
  }
}
