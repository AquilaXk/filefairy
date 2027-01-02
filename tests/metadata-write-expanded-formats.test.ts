import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getFfmpegPath } from '../src/lib/conversions/media';
import { resolveFfprobeBinary } from '../src/lib/conversions/media-ffprobe';
import { validateJobGraph } from '../src/lib/jobs/graph';
import { MetadataFieldError, MetadataWriteUnsupportedError } from '../src/lib/jobs/metadata/errors';
import { editExif, readExif, readTiffXmp } from '../src/lib/jobs/metadata/exif';
import { readMetadata } from '../src/lib/jobs/metadata/read';
import { writeMetadata } from '../src/lib/jobs/metadata/write';
import { namedTasksToJobGraph } from '../src/lib/jobs/named-tasks';
import { refusalCodeOf } from '../src/lib/refusal-codes';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

runWithoutFileConfinement();

function extractWebpChunkPayload(webp: Buffer, fourcc: string): Buffer | null {
  let at = 12;
  const end = 8 + webp.readUInt32LE(4);
  while (at + 8 <= end) {
    const type = webp.toString('latin1', at, at + 4);
    const size = webp.readUInt32LE(at + 4);
    if (type === fourcc) return webp.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  return null;
}

function probeFormatJson(buf: Buffer, ext: string): { format: { tags?: Record<string, string>; format_name?: string }; streams: Array<{ codec_name?: string; codec_type?: string }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta_oracle_'));
  try {
    const p = path.join(dir, `probe.${ext}`);
    fs.writeFileSync(p, buf);
    const out = execFileSync(resolveFfprobeBinary(), ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', p], {
      stdio: 'pipe',
    });
    return JSON.parse(out.toString('utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('metadata.write expanded formats (WebP, TIFF, MP4, MP3)', () => {
  let tmpDir: string;
  let mp4Source: Buffer;
  let mp3Source: Buffer;

  beforeAll(() => {
    const ffmpegBin = getFfmpegPath();
    if (!ffmpegBin) {
      throw new Error('FFmpeg binary is required for expanded metadata format tests.');
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta_exp_'));
    const mp4Path = path.join(tmpDir, 'src.mp4');
    const mp3Path = path.join(tmpDir, 'src.mp3');
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=navy:s=32x32:d=0.3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3',
        '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p',
        mp4Path,
      ],
      { stdio: 'pipe' }
    );
    execFileSync(
      ffmpegBin,
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'libmp3lame', '-b:a', '64k', mp3Path],
      { stdio: 'pipe' }
    );
    mp4Source = fs.readFileSync(mp4Path);
    mp3Source = fs.readFileSync(mp3Path);
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('WebP lossless RIFF/VP8X metadata rewriting', () => {
    it('upgrades simple lossy VP8 WebP to VP8X, preserves bitstream and pixels identically, and reads back EXIF + XMP', async () => {
      const lossy = await sharp({
        create: { width: 16, height: 12, channels: 3, background: { r: 30, g: 120, b: 200 } },
      }).webp({ quality: 80 }).toBuffer();
      const origVp8 = extractWebpChunkPayload(lossy, 'VP8 ');
      expect(origVp8).not.toBeNull();

      const written = await writeMetadata(lossy, 'photo.webp', {
        Artist: 'Alice Lee',
        Copyright: '(c) 2026 Studio',
        Orientation: 1,
        'XMP:Title': 'Coastal Morning',
        'XMP:Subject': ['ocean', 'sunrise'],
      });
      expect(written.mimeType).toBe('image/webp');
      expect(written.filename).toBe('photo.webp');

      // Bitstream chunk must remain byte-for-byte identical (zero re-encoding)
      expect(extractWebpChunkPayload(written.buffer, 'VP8 ')!.equals(origVp8!)).toBe(true);

      // Decoded pixels must be identical
      const inRaw = await sharp(lossy).raw().toBuffer();
      const outRaw = await sharp(written.buffer).raw().toBuffer();
      expect(inRaw.equals(outRaw)).toBe(true);

      // VP8X flags must have EXIF (0x08) and XMP (0x04) set
      const vp8x = extractWebpChunkPayload(written.buffer, 'VP8X')!;
      expect(vp8x[0] & 0x0c).toBe(0x0c);

      // Independent oracle: Sharp + direct block parser + readMetadata
      const meta = await sharp(written.buffer).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(16);
      expect(meta.height).toBe(12);
      expect(readExif(meta.exif!).EXIF).toMatchObject({ Artist: 'Alice Lee', Copyright: '(c) 2026 Studio', Orientation: 1 });

      const report = await readMetadata(written.buffer, 'photo.webp');
      expect(report.EXIF).toMatchObject({ Artist: 'Alice Lee', Copyright: '(c) 2026 Studio', Orientation: 1 });
      expect(report.XMP).toMatchObject({ Title: 'Coastal Morning', Subject: ['ocean', 'sunrise'] });
    });

    it('upgrades lossless VP8L with alpha to VP8X preserving alpha flag and edits/removes existing EXIF', async () => {
      const losslessAlpha = await sharp({
        create: { width: 10, height: 14, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.4 } },
      }).webp({ lossless: true }).toBuffer();
      const origVp8l = extractWebpChunkPayload(losslessAlpha, 'VP8L')!;

      const step1 = await writeMetadata(losslessAlpha, 'badge.webp', { Artist: 'First', Make: 'Acme', 'XMP:Title': 'Badge' });
      const vp8x = extractWebpChunkPayload(step1.buffer, 'VP8X')!;
      expect(vp8x[0] & 0x10).toBe(0x10); // Alpha flag preserved
      expect(extractWebpChunkPayload(step1.buffer, 'VP8L')!.equals(origVp8l)).toBe(true);

      // Edit & clear EXIF while keeping XMP intact
      const step2 = await writeMetadata(step1.buffer, 'badge.webp', { Artist: 'Second', Make: null });
      const report = await readMetadata(step2.buffer, 'badge.webp');
      expect(report.EXIF).toMatchObject({ Artist: 'Second' });
      expect((report.EXIF as Record<string, unknown>).Make).toBeUndefined();
      expect(report.XMP).toMatchObject({ Title: 'Badge' });

      // Existing XMP packet is merged rather than overwritten
      const step3 = await writeMetadata(step1.buffer, 'badge.webp', { 'XMP:Description': 'Merged Description' });
      const report3 = await readMetadata(step3.buffer, 'badge.webp');
      expect(report3.XMP).toMatchObject({ Title: 'Badge', Description: 'Merged Description' });
    });

    it('fails closed on corrupted or non-WebP containers', async () => {
      const nonWebpErr = await writeMetadata(Buffer.from('not-webp'), 'bad.webp', { Artist: 'x' }).catch((e) => e);
      expect(nonWebpErr).toBeInstanceOf(MetadataWriteUnsupportedError);
      expect(nonWebpErr.refusalCode).toBe('metadata_write_unsupported');

      const valid = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#112233' } }).webp().toBuffer();
      const truncErr = await writeMetadata(valid.subarray(0, valid.length - 5), 'trunc.webp', { Artist: 'x' }).catch((e) => e);
      expect(truncErr).toBeInstanceOf(MetadataWriteUnsupportedError);
      expect(truncErr.message).toMatch(/WebP|RIFF|truncat/i);

      const riffWave = Buffer.from('RIFF\x10\x00\x00\x00WAVEfmt \x00\x00\x00\x00');
      const fakeErr = await writeMetadata(riffWave, 'fake.webp', { Artist: 'x' }).catch((e) => e);
      expect(fakeErr).toBeInstanceOf(MetadataWriteUnsupportedError);
      expect(fakeErr.refusalCode).toBe('metadata_write_unsupported');
    });
  });

  describe('TIFF lossless EXIF & XMP writing', () => {
    it('writes EXIF and XMP into TIFF without changing pixel data and reads all fields back', async () => {
      const tiffIn = await sharp({
        create: { width: 8, height: 6, channels: 3, background: { r: 44, g: 55, b: 66 } },
      }).tiff({ compression: 'lzw' }).toBuffer();

      const written = await writeMetadata(tiffIn, 'scan.tiff', {
        Artist: 'Scanner Operator',
        Copyright: '2026 Archive',
        DateTimeOriginal: '2026:03:04 05:06:07',
        'XMP:Title': 'Archival Plate',
        'XMP:Subject': ['archival', 'plate'],
      });
      expect(written.mimeType).toBe('image/tiff');
      expect(written.filename).toBe('scan.tiff');

      // Pixel equality
      const inRaw = await sharp(tiffIn).raw().toBuffer();
      const outRaw = await sharp(written.buffer).raw().toBuffer();
      expect(inRaw.equals(outRaw)).toBe(true);

      // Independent EXIF & XMP verification + .tif second update removing Artist
      expect(readExif(written.buffer).EXIF).toMatchObject({
        Artist: 'Scanner Operator',
        Copyright: '2026 Archive',
        DateTimeOriginal: '2026:03:04 05:06:07',
      });
      expect(readTiffXmp(written.buffer)).toContain('Archival Plate');

      const report = await readMetadata(written.buffer, 'scan.tif');
      expect(report.EXIF).toMatchObject({
        Artist: 'Scanner Operator',
        Copyright: '2026 Archive',
        DateTimeOriginal: '2026:03:04 05:06:07',
      });
      expect(report.XMP).toMatchObject({ Title: 'Archival Plate', Subject: ['archival', 'plate'] });

      const removed = await writeMetadata(written.buffer, 'scan.tif', { Artist: null });
      const report2 = await readMetadata(removed.buffer, 'scan.tif');
      expect((report2.EXIF as Record<string, unknown>).Artist).toBeUndefined();
      expect(report2.EXIF).toMatchObject({ Copyright: '2026 Archive' });

      // Existing XMP packet merges without losing earlier XMP properties
      const mergedTiff = await writeMetadata(written.buffer, 'scan.tif', { 'XMP:Description': 'Merged Scan' });
      const report3 = await readMetadata(mergedTiff.buffer, 'scan.tif');
      expect(report3.XMP).toMatchObject({ Title: 'Archival Plate', Subject: ['archival', 'plate'], Description: 'Merged Scan' });
    });

    it('rejects malformed or EXIF-only TIFF headers without image dimensions fail-closed', async () => {
      const exifOnly = editExif(null, { Artist: 'NotATiffImage' });
      const exifErr = await writeMetadata(exifOnly, 'bad.tiff', { Artist: 'x' }).catch((e) => e);
      expect(exifErr).toBeInstanceOf(MetadataWriteUnsupportedError);
      expect(exifErr.refusalCode).toBe('metadata_write_unsupported');

      const badTiffErr = await writeMetadata(Buffer.from('bad-tiff'), 'bad.tif', { Artist: 'x' }).catch((e) => e);
      expect(badTiffErr).toBeInstanceOf(MetadataWriteUnsupportedError);
      expect(badTiffErr.refusalCode).toBe('metadata_write_unsupported');
      expect(badTiffErr.message).toMatch(/EXIF|TIFF|header/i);
    });
  });

  describe('MP4 & MP3 stream-copy metadata rewriting', () => {
    it('writes, normalizes, and clears MP4 tags via stream copy without re-encoding and verifies with ffprobe + readMetadata', async () => {
      const written = await writeMetadata(mp4Source, 'clip.mp4', {
        'QuickTime:Title': 'Summer Demo',
        Artist: 'Video Maker',
        Album: 'Sessions',
        AlbumArtist: 'Collective',
        Genre: 'Documentary',
        Year: '2026',
        Comment: 'Clean copy',
        Composer: 'Synth One',
        Track: '2/8',
        Copyright: '2026 Studio',
        Description: 'Clip description',
      });
      expect(written.mimeType).toBe('video/mp4');
      expect(written.filename).toBe('clip.mp4');

      // Ensure moov appears before mdat (-movflags +faststart)
      const moovOffset = written.buffer.indexOf('moov');
      const mdatOffset = written.buffer.indexOf('mdat');
      expect(moovOffset).toBeGreaterThan(-1);
      expect(mdatOffset).toBeGreaterThan(-1);
      expect(moovOffset).toBeLessThan(mdatOffset);

      const probed = probeFormatJson(written.buffer, 'mp4');
      expect(probed.streams.map((s) => s.codec_name)).toEqual(['h264', 'aac']);
      expect(probed.format.tags).toMatchObject({
        title: 'Summer Demo',
        artist: 'Video Maker',
        album: 'Sessions',
        album_artist: 'Collective',
        genre: 'Documentary',
        date: '2026',
        comment: 'Clean copy',
        composer: 'Synth One',
        track: '2/8',
        copyright: '2026 Studio',
        description: 'Clip description',
      });

      const report = await readMetadata(written.buffer, 'clip.mp4');
      expect(report.Media).toMatchObject({
        Title: 'Summer Demo',
        Artist: 'Video Maker',
        Album: 'Sessions',
        AlbumArtist: 'Collective',
        Genre: 'Documentary',
        Date: '2026',
      });

      // Null clears tag via -metadata key=
      const cleared = await writeMetadata(written.buffer, 'clip.mp4', { Title: null, 'QuickTime:Comment': null });
      const probedCleared = probeFormatJson(cleared.buffer, 'mp4');
      expect(probedCleared.format.tags?.title).toBeUndefined();
      expect(probedCleared.format.tags?.comment).toBeUndefined();
      expect(probedCleared.format.tags?.artist).toBe('Video Maker');
    });

    it('writes, normalizes, and clears MP3 ID3v2.3 tags via stream copy without re-encoding', async () => {
      const written = await writeMetadata(mp3Source, 'song.mp3', {
        'ID3:Title': 'Night Drive',
        'id3:artist': 'DJ Echo',
        Album: 'Late Hours',
        album_artist: 'Echo Project',
        Genre: 'Ambient',
        Year: '2026',
        Comment: 'Mastered',
        Composer: 'Echo',
        Track: '1/12',
        Copyright: '2026 Echo',
      });
      expect(written.mimeType).toBe('audio/mpeg');
      expect(written.filename).toBe('song.mp3');
      // Verify ID3v2.3 header magic ('ID3' + version major 3)
      expect(written.buffer.subarray(0, 4).equals(Buffer.from([0x49, 0x44, 0x33, 0x03]))).toBe(true);

      const probed = probeFormatJson(written.buffer, 'mp3');
      expect(probed.streams.map((s) => s.codec_name)).toEqual(['mp3']);
      expect(probed.format.tags).toMatchObject({
        title: 'Night Drive',
        artist: 'DJ Echo',
        album: 'Late Hours',
        album_artist: 'Echo Project',
        genre: 'Ambient',
        comment: 'Mastered',
        composer: 'Echo',
        track: '1/12',
        copyright: '2026 Echo',
      });

      const report = await readMetadata(written.buffer, 'song.mp3');
      expect(report.Media).toMatchObject({
        Title: 'Night Drive',
        Artist: 'DJ Echo',
        Album: 'Late Hours',
        AlbumArtist: 'Echo Project',
      });

      const cleared = await writeMetadata(written.buffer, 'song.mp3', { Title: null });
      expect(probeFormatJson(cleared.buffer, 'mp3').format.tags?.title).toBeUndefined();
    });

    it('refuses unsupported tags, invalid group prefixes, NUL/CR/LF injection, and corrupt media containers fail-closed', async () => {
      const badFieldCases: Array<Record<string, string | null>> = [
        { duration: '999' },
        { 'EXIF:Artist': 'Alice' },
        { 'PDF:Title': 'T' },
        { title: 'bad\nnewline' },
        { artist: 'bad\rcarriage' },
        { album: 'bad\0nul' },
        { 'title\n': 'badkey' },
      ];
      for (const bad of badFieldCases) {
        const err = await writeMetadata(mp4Source, 'clip.mp4', bad).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(MetadataFieldError);
        expect(refusalCodeOf(err)).toBe('metadata_field_invalid');
      }

      await expect(writeMetadata(Buffer.from('not-an-mp4-container'), 'bad.mp4', { Title: 'x' })).rejects.toBeInstanceOf(
        MetadataWriteUnsupportedError
      );
      await expect(writeMetadata(Buffer.from('not-an-mp3-container'), 'bad.mp3', { Title: 'x' })).rejects.toBeInstanceOf(
        MetadataWriteUnsupportedError
      );
    });
  });

  it('validates metadata/write graphs for webp, tif, tiff, mp4, and mp3 in validateJobGraph', () => {
    for (const [ext, fields] of [
      ['webp', { Artist: 'Ann' }],
      ['tif', { Artist: 'Ann' }],
      ['tiff', { Copyright: '2026' }],
      ['mp4', { Title: 'Demo' }],
      ['mp3', { Artist: 'Echo' }],
    ] as const) {
      const translated = namedTasksToJobGraph({
        src: { operation: 'import/upload', storage_key: `uploads/user/sample.${ext}` },
        meta: { operation: 'metadata/write', input: 'src', options: { metadata: { set: fields } } },
        out: { operation: 'export/url', input: 'meta' },
      });
      expect(translated.ok).toBe(true);
      if (translated.ok) {
        const res = validateJobGraph(translated.graph);
        expect(res.valid, JSON.stringify(res.errors)).toBe(true);
      }
    }
  });
});
