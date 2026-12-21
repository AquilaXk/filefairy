import { ConversionFailedError } from '../types';
import { decompressMtx } from './font-eot-mtx';

/** Embedded OpenType header facts (W3C member submission "Embedded OpenType (EOT) File Format"; Flags at offset 12). */
const EOT_HEADER_MIN_BYTES = 36;
const EOT_FONT_DATA_SIZE_OFFSET = 4;
const EOT_FLAGS_OFFSET = 12;
const EOT_MAGIC_OFFSET = 34;
const EOT_MAGIC = 0x504c;
const EOT_FLAG_COMPRESSED = 0x4;
const EOT_FLAG_XOR_ENCRYPTED = 0x10000000;
const EOT_XOR_KEY = 0x50;
const SFNT_HEADER_BYTES = 12;
const MTX_HEADER_BYTES = 10;

/**
 * The font data of an EOT file: the last `FontDataSize` bytes, XOR-decrypted with 0x50 when the flag says so, and
 * decompressed with MicroType Express (MTX) when `TTEMBED_TTCOMPRESSED` (0x4) is set. A size the file cannot hold is refused.
 */
export function eotFontData(buffer: Buffer): Buffer {
  if (buffer.length < EOT_HEADER_MIN_BYTES || buffer.readUInt16LE(EOT_MAGIC_OFFSET) !== EOT_MAGIC) {
    throw new ConversionFailedError('Invalid EOT font: missing LP signature at offset 34.');
  }
  const fontDataSize = buffer.readUInt32LE(EOT_FONT_DATA_SIZE_OFFSET);
  const flags = buffer.readUInt32LE(EOT_FLAGS_OFFSET);
  const compressed = (flags & EOT_FLAG_COMPRESSED) !== 0;
  const minDataSize = compressed ? MTX_HEADER_BYTES : SFNT_HEADER_BYTES;
  if (fontDataSize < minDataSize || fontDataSize > buffer.length) {
    throw new ConversionFailedError('Invalid EOT font: the font data it declares does not fit in the file.');
  }
  const fontData = Buffer.from(buffer.subarray(buffer.length - fontDataSize));
  if ((flags & EOT_FLAG_XOR_ENCRYPTED) !== 0) for (let at = 0; at < fontData.length; at += 1) fontData[at] ^= EOT_XOR_KEY;
  return compressed ? decompressMtx(fontData) : fontData;
}
