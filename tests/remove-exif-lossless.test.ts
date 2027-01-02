import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { editExif } from '../src/lib/jobs/metadata/exif';
import {
  ImageContainerError,
  readEmbeddedBlocks,
  stripImageMetadataBlocks,
  withEmbeddedBlocks,
} from '../src/lib/jobs/metadata/image-blocks';
import { runRemoveExifTool } from '../src/lib/tools/web-tool-ops';

const XMP_PACKET = Buffer.from(
  '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Secret Author</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
  'utf8'
);

async function pixelSha256(buf: Buffer): Promise<string> {
  const raw = await sharp(buf).raw().toBuffer();
  return createHash('sha256').update(raw).digest('hex');
}

function makeJpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function insertJpegSegmentsAfterSoi(jpeg: Buffer, segments: readonly Buffer[]): Buffer {
  return Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return out;
}

function insertPngChunksBeforeIend(png: Buffer, chunks: readonly Buffer[]): Buffer {
  // IEND is the final 12 bytes of a valid PNG.
  const iendStart = png.length - 12;
  return Buffer.concat([png.subarray(0, iendStart), ...chunks, png.subarray(iendStart)]);
}

async function baseRgbPattern(): Promise<Buffer> {
  const width = 48;
  const height = 32;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      rgb[idx] = (x * 5 + y * 3) & 0xff;
      rgb[idx + 1] = (y * 7 + 40) & 0xff;
      rgb[idx + 2] = (x * 3 + 120) & 0xff;
    }
  }
  return sharp(rgb, { raw: { width, height, channels: 3 } })
    .withIccProfile('p3')
    .png()
    .toBuffer();
}

describe('lossless stripImageMetadataBlocks and runRemoveExifTool', () => {
  it('JPEG: strips EXIF, XMP, IPTC (APP13), APP12, and COM while keeping Display-P3 ICC and exact pixels', async () => {
    const basePng = await baseRgbPattern();
    const baseJpeg = await sharp(basePng).keepIccProfile().jpeg({ quality: 88 }).toBuffer();
    const exifBlock = editExif(null, { Make: 'CameraCorp', Artist: 'Private User', GPSLatitude: 37.7749, GPSLongitude: -122.4194 });
    const withExifXmp = withEmbeddedBlocks(baseJpeg, 'jpeg', { exif: exifBlock, xmp: XMP_PACKET });
    const comSegment = makeJpegSegment(0xfe, Buffer.from('Secret JPEG comment', 'utf8'));
    const iptcSegment = makeJpegSegment(0xed, Buffer.from('Photoshop 3.0\x008BIM\x04\x04\x00\x00\x00\x00\x00\x04test', 'latin1'));
    const app12Segment = makeJpegSegment(0xec, Buffer.from('Ducky\0\x01\0\x04\0\0\0\x50', 'latin1'));
    const polluted = insertJpegSegmentsAfterSoi(withExifXmp, [comSegment, iptcSegment, app12Segment]);

    const beforeMeta = await sharp(polluted).metadata();
    expect(beforeMeta.icc?.length).toBeGreaterThan(100);
    expect(beforeMeta.exif).toBeDefined();
    expect(beforeMeta.xmp).toBeDefined();
    expect(beforeMeta.iptc).toBeDefined();
    const beforePixels = await pixelSha256(polluted);

    const toolRes = await runRemoveExifTool(polluted, 'photo.jpg', 'jpg');
    expect(toolRes.filename).toBe('photo-no-exif.jpg');
    expect(toolRes.mimeType).toBe('image/jpeg');

    const afterMeta = await sharp(toolRes.buffer).metadata();
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.xmp).toBeUndefined();
    expect(afterMeta.iptc).toBeUndefined();
    expect(afterMeta.icc).toBeDefined();
    expect(afterMeta.icc?.equals(beforeMeta.icc!)).toBe(true);
    expect(readEmbeddedBlocks(toolRes.buffer, 'jpeg')).toEqual({ exif: null, xmp: null });
    expect(toolRes.buffer.includes(Buffer.from('Secret JPEG comment'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('Photoshop 3.0'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('Ducky'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('Secret Author'))).toBe(false);
    // Zero re-encoding: decoded pixel bytes are bit-for-bit identical.
    expect(await pixelSha256(toolRes.buffer)).toBe(beforePixels);
  });

  it('PNG: strips eXIf, tEXt, zTXt, iTXt (XMP), and tIME while preserving iCCP (Display-P3) and exact pixels', async () => {
    const basePng = await baseRgbPattern();
    const exifBlock = editExif(null, { Make: 'ScannerCorp', Copyright: 'Private' });
    const withBlocks = withEmbeddedBlocks(basePng, 'png', { exif: exifBlock, xmp: XMP_PACKET });
    const textChunk = makePngChunk('tEXt', Buffer.from('Comment\0Hidden PNG comment', 'latin1'));
    const ztxtChunk = makePngChunk('zTXt', Buffer.concat([Buffer.from('Author\0\0', 'latin1'), zlib.deflateSync(Buffer.from('Compressed Secret'))]));
    const timeChunk = makePngChunk('tIME', Buffer.from([0x07, 0xea, 0x01, 0x02, 0x03, 0x04, 0x05]));
    const polluted = insertPngChunksBeforeIend(withBlocks, [textChunk, ztxtChunk, timeChunk]);

    const beforeMeta = await sharp(polluted).metadata();
    expect(beforeMeta.icc?.length).toBeGreaterThan(100);
    const beforePixels = await pixelSha256(polluted);

    const toolRes = await runRemoveExifTool(polluted, 'graphic.png', 'png');
    const afterMeta = await sharp(toolRes.buffer).metadata();
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.xmp).toBeUndefined();
    expect(afterMeta.icc?.equals(beforeMeta.icc!)).toBe(true);
    expect(readEmbeddedBlocks(toolRes.buffer, 'png')).toEqual({ exif: null, xmp: null });
    expect(toolRes.buffer.includes(Buffer.from('Hidden PNG comment'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('tEXt'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('zTXt'))).toBe(false);
    expect(toolRes.buffer.includes(Buffer.from('tIME'))).toBe(false);
    expect(await pixelSha256(toolRes.buffer)).toBe(beforePixels);
  });

  it('WebP: strips EXIF and XMP, updates VP8X flags and RIFF size, preserves Display-P3 ICCP and alpha, and keeps exact pixels', async () => {
    const basePng = await baseRgbPattern();
    const withAlpha = await sharp(basePng)
      .ensureAlpha(0.75)
      .keepIccProfile()
      .webp({ quality: 85 })
      .toBuffer();
    const exifBlock = editExif(null, { Make: 'WebPCam', Artist: 'Private' });
    const polluted = withEmbeddedBlocks(withAlpha, 'webp', { exif: exifBlock, xmp: XMP_PACKET });

    const beforeMeta = await sharp(polluted).metadata();
    expect(beforeMeta.icc?.length).toBeGreaterThan(100);
    expect(beforeMeta.hasAlpha).toBe(true);
    expect(beforeMeta.exif).toBeDefined();
    expect(beforeMeta.xmp).toBeDefined();
    const beforePixels = await pixelSha256(polluted);

    const toolRes = await runRemoveExifTool(polluted, 'pic.webp', 'webp');
    const afterMeta = await sharp(toolRes.buffer).metadata();
    expect(afterMeta.exif).toBeUndefined();
    expect(afterMeta.xmp).toBeUndefined();
    expect(afterMeta.hasAlpha).toBe(true);
    expect(afterMeta.icc?.equals(beforeMeta.icc!)).toBe(true);
    expect(readEmbeddedBlocks(toolRes.buffer, 'webp')).toEqual({ exif: null, xmp: null });
    expect(toolRes.buffer.readUInt32LE(4)).toBe(toolRes.buffer.length - 8);
    expect(await pixelSha256(toolRes.buffer)).toBe(beforePixels);

    // Simple WebP without ICC/alpha simplifies cleanly back to non-VP8X RIFF when EXIF/XMP are stripped.
    const plainWebp = await sharp(basePng).webp({ quality: 85 }).toBuffer();
    const plainWithExif = withEmbeddedBlocks(plainWebp, 'webp', { exif: exifBlock });
    const strippedPlain = stripImageMetadataBlocks(plainWithExif, 'webp');
    expect(readEmbeddedBlocks(strippedPlain, 'webp')).toEqual({ exif: null, xmp: null });
    expect(strippedPlain.toString('latin1', 12, 16)).not.toBe('VP8X');
    expect(await pixelSha256(strippedPlain)).toBe(await pixelSha256(plainWebp));
  });

  it('rejects truncated and malformed JPEG/PNG/WebP containers fail-closed with ImageContainerError', async () => {
    const basePng = await baseRgbPattern();
    const validJpeg = await sharp(basePng).jpeg().toBuffer();
    const validWebp = await sharp(basePng).webp().toBuffer();

    // Truncated / malformed JPEG
    expect(() => stripImageMetadataBlocks(Buffer.from([0x00, 0x00]), 'jpeg')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x01]), 'jpeg')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'jpeg')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(validJpeg.subarray(0, 12), 'jpeg')).toThrow(ImageContainerError);

    // Truncated / malformed PNG
    expect(() => stripImageMetadataBlocks(Buffer.from('not a png'), 'png')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(basePng.subarray(0, basePng.length - 12), 'png')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(basePng.subarray(0, 20), 'png')).toThrow(ImageContainerError);

    // Truncated / malformed WebP
    expect(() => stripImageMetadataBlocks(Buffer.from('RIFF\x10\0\0\0WEBP'), 'webp')).toThrow(ImageContainerError);
    expect(() => stripImageMetadataBlocks(validWebp.subarray(0, validWebp.length - 5), 'webp')).toThrow(ImageContainerError);
  });

  it('falls back cleanly to sharp for TIFF containers and preserves valid output', async () => {
    const basePng = await baseRgbPattern();
    const tiff = await sharp(basePng).tiff().toBuffer();
    const res = await runRemoveExifTool(tiff, 'scan.tiff', 'tiff');
    expect(res.filename).toBe('scan-no-exif.tiff');
    const meta = await sharp(res.buffer).metadata();
    expect(meta.format).toBe('tiff');
    expect(meta.width).toBe(48);
    expect(meta.height).toBe(32);
  });
});
