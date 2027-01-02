import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { getFfmpegPath, getFfprobePath } from '../src/lib/conversions/media';
import { applyImageWatermark, IMAGE_WATERMARK_FORMATS } from '../src/lib/conversions/image-watermark';
import { deflateRawInBlocks } from '../src/lib/conversions/deflate-blocks';
import { applyPdfWatermark } from '../src/lib/conversions/pdf-postprocess/watermark';
import { unlockPdf } from '../src/lib/conversions/pdf-postprocess/unlock';
import * as pageTreeMod from '../src/lib/conversions/pdf-postprocess/page-tree';
import * as pdfAccessMod from '../src/lib/conversions/pdf-access';
import { internalToolPaths } from '../src/lib/api/openapi/paths/internal-tools';
import * as metadataWrite from '../src/lib/jobs/metadata/write';
import { Queue } from '../src/lib/queue/bullmq-engine';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { finishedData } from '../src/lib/queue/ended-jobs';
import { dispatchEngine } from '../src/lib/queue/dispatch-engine';
import { dispatchSyncWebTool } from '../src/lib/queue/wait-for-job';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { storageProvider } from '../src/lib/storage';
import * as enqueueMod from '../src/lib/queue/enqueue';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { MAX_TOOL_OUTPUT_BYTES } from '../src/lib/tools/tool-names';
import {
  EXTRACT_AUDIO_FORMATS,
  editMetadataOptionsOf,
  runMediaPackageTool,
  runResizeImageTool,
} from '../src/lib/tools/web-tool-ops';
import { parseToolOptions, runWebTool } from '../src/lib/tools/web-tools';
import { PayloadLimitError } from '../src/lib/types';
import { oracleTest } from './helpers/oracle-test';

async function samplePng(width = 8, height = 4): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } }).png().toBuffer();
}

function fileOutput(output: Awaited<ReturnType<typeof runWebTool>>) {
  if (output.kind !== 'file') throw new Error('expected a file output');
  return output;
}

describe('utility image and media tool options', () => {
  it('accepts nested and flat resize options and maps the reference fit names', () => {
    expect(parseToolOptions('resize-image', JSON.stringify({ width: 640, fit: 'max' }))).toEqual({
      resize: { width: 640, fit: 'inside' },
    });
    expect(parseToolOptions('resize-image', JSON.stringify({ resize: { height: 480, fit: 'crop' } }))).toEqual({
      resize: { height: 480, fit: 'cover' },
    });
    expect(parseToolOptions('resize-image', JSON.stringify({ width: 640 }))).toEqual({
      resize: { width: 640, fit: 'inside' },
    });
    expect(() => parseToolOptions('resize-image', JSON.stringify({}))).toThrow(/width or height/);
    expect(() => parseToolOptions('resize-image', JSON.stringify({ width: 0 }))).toThrow(/between 1 and 32767/);
  });

  it('parses crop dimensions, explicit coordinates, and position while rejecting invalid combinations', () => {
    expect(parseToolOptions('crop-image', JSON.stringify({ crop: { width: 300, height: 200, fit: 'fill' } }))).toEqual({
      crop: { width: 300, height: 200 },
    });
    expect(parseToolOptions('crop-image', JSON.stringify({ crop: { width: 300, height: 200, left: 10, top: 20 } }))).toEqual({
      crop: { width: 300, height: 200, left: 10, top: 20 },
    });
    expect(parseToolOptions('crop-image', JSON.stringify({ crop: { width: 300, height: 200, position: 'attention' } }))).toEqual({
      crop: { width: 300, height: 200, position: 'attention' },
    });
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300 }))).toThrow(/width and a height/);
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300, height: 200, left: 10 }))).toThrow(/left.*top/);
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300, height: 200, top: 10 }))).toThrow(/left.*top/);
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300, height: 200, left: -1, top: 0 }))).toThrow(/between 0/);
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300, height: 200, left: 0, top: 0, position: 'north' }))).toThrow(/cannot be combined/);
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300, height: 200, position: 'diagonal' }))).toThrow(/crop\.position/);
  });

  it('parses trim boundaries and rejects an inverted numeric range', () => {
    expect(parseToolOptions('trim-video', JSON.stringify({ trim: { start: '00:00:01', end: '00:00:03' } }))).toEqual({
      trim: { start: '00:00:01', end: '00:00:03' },
    });
    expect(parseToolOptions('trim-audio', JSON.stringify({ end: 2.5 }))).toEqual({ trim: { end: 2.5 } });
    expect(() => parseToolOptions('trim-audio', JSON.stringify({ start: 3, end: 1 }))).toThrow(/greater/);
    expect(() => parseToolOptions('trim-video', JSON.stringify({ start: '00:00:03', end: '00:00:01' }))).toThrow(/greater/);
    expect(() => parseToolOptions('trim-video', JSON.stringify({}))).toThrow(/start or end/);
    expect(() => parseToolOptions('trim-video', JSON.stringify({ start: 'one minute' }))).toThrow(/timestamp/);
  });

  it('selects the extracted audio format and rejects unsupported targets', () => {
    expect(parseToolOptions('extract-audio', JSON.stringify({ extractAudio: { format: 'wav' } }))).toEqual({
      extractAudio: { format: 'wav' },
    });
    expect(parseToolOptions('extract-audio', '{}')).toEqual({ extractAudio: { format: 'mp3' } });
    expect(() => parseToolOptions('extract-audio', JSON.stringify({ format: 'mp4' }))).toThrow(/must be one of/);
  });

  it('names the result of each utility tool', () => {
    expect(resultNameOf('resize-image', 'photo.png', {})).toBe('photo-resized.png');
    expect(resultNameOf('crop-image', 'photo.jpg', {})).toBe('photo-cropped.jpg');
    expect(resultNameOf('remove-exif', 'photo.webp', {})).toBe('photo-no-exif.webp');
    expect(resultNameOf('trim-video', 'clip.mp4', {})).toBe('clip-trimmed.mp4');
    expect(resultNameOf('trim-audio', 'song.wav', {})).toBe('song-trimmed.wav');
    expect(resultNameOf('extract-audio', 'clip.mp4', { extractAudio: { format: 'wav' } })).toBe('clip.wav');
  });
});

describe('utility image tools run on the image pipeline', () => {
  it('resizes a PNG to the requested width and keeps its aspect ratio', async () => {
    const output = fileOutput(await runWebTool('resize-image', [{ name: 'photo.png', buffer: await samplePng() }], {
      resize: { width: 4, fit: 'inside' },
    }));
    expect(output.filename).toBe('photo-resized.png');
    expect(output.mimeType).toBe('image/png');
    const meta = await sharp(output.buffer).metadata();
    expect({ width: meta.width, height: meta.height }).toEqual({ width: 4, height: 2 });
  });

  it('center-crops a PNG to the exact requested box', async () => {
    const output = fileOutput(await runWebTool('crop-image', [{ name: 'photo.png', buffer: await samplePng() }], {
      crop: { width: 4, height: 2 },
    }));
    expect(output.filename).toBe('photo-cropped.png');
    const meta = await sharp(output.buffer).metadata();
    expect({ width: meta.width, height: meta.height }).toEqual({ width: 4, height: 2 });
  });

  it('extracts exact explicit left/top coordinates and refuses out-of-bounds rectangles fail-closed', async () => {
    // 4-quadrant 8x4 PNG: top-left red, top-right green, bottom-left blue, bottom-right yellow
    const raw = Buffer.alloc(8 * 4 * 3);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 8; x++) {
        const i = (y * 8 + x) * 3;
        if (y < 2 && x < 4) { raw[i] = 250; raw[i + 1] = 10; raw[i + 2] = 10; }
        else if (y < 2) { raw[i] = 10; raw[i + 1] = 250; raw[i + 2] = 10; }
        else if (x < 4) { raw[i] = 10; raw[i + 1] = 10; raw[i + 2] = 250; }
        else { raw[i] = 250; raw[i + 1] = 250; raw[i + 2] = 10; }
      }
    }
    const quad = await sharp(raw, { raw: { width: 8, height: 4, channels: 3 } }).png().toBuffer();

    const br = fileOutput(await runWebTool('crop-image', [{ name: 'quad.png', buffer: quad }], {
      crop: { left: 4, top: 2, width: 4, height: 2 },
    }));
    const brRaw = await sharp(br.buffer).raw().toBuffer({ resolveWithObject: true });
    expect({ width: brRaw.info.width, height: brRaw.info.height }).toEqual({ width: 4, height: 2 });
    expect([brRaw.data[0], brRaw.data[1], brRaw.data[2]]).toEqual([250, 250, 10]);

    const west = fileOutput(await runWebTool('crop-image', [{ name: 'quad.png', buffer: quad }], {
      crop: { width: 4, height: 4, position: 'west' },
    }));
    const westRaw = await sharp(west.buffer).raw().toBuffer({ resolveWithObject: true });
    expect({ width: westRaw.info.width, height: westRaw.info.height }).toEqual({ width: 4, height: 4 });
    expect([westRaw.data[0], westRaw.data[1], westRaw.data[2]]).toEqual([250, 10, 10]);

    const east = fileOutput(await runWebTool('crop-image', [{ name: 'quad.png', buffer: quad }], {
      crop: { width: 4, height: 4, position: 'east' },
    }));
    const eastRaw = await sharp(east.buffer).raw().toBuffer({ resolveWithObject: true });
    expect({ width: eastRaw.info.width, height: eastRaw.info.height }).toEqual({ width: 4, height: 4 });
    expect([eastRaw.data[0], eastRaw.data[1], eastRaw.data[2]]).toEqual([10, 250, 10]);

    await expect(
      runWebTool('crop-image', [{ name: 'quad.png', buffer: quad }], { crop: { left: 5, top: 0, width: 4, height: 2 } })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/exceeds image dimensions/) });
    await expect(
      runWebTool('crop-image', [{ name: 'quad.png', buffer: quad }], { crop: { left: 0, top: 3, width: 4, height: 2 } })
    ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/exceeds image dimensions/) });
  });

  it('removes EXIF metadata from a JPEG and an AVIF', async () => {
    const tagged = await sharp(await samplePng(12, 8))
      .jpeg({ quality: 90 })
      .withExif({ IFD0: { Artist: 'Camera Owner', Copyright: 'Sample' } })
      .toBuffer();
    expect((await sharp(tagged).metadata()).exif).toBeDefined();
    const output = fileOutput(await runWebTool('remove-exif', [{ name: 'photo.jpg', buffer: tagged }], {}));
    expect(output.filename).toBe('photo-no-exif.jpg');
    expect(output.mimeType).toBe('image/jpeg');
    const meta = await sharp(output.buffer).metadata();
    expect(meta.exif).toBeUndefined();
    expect({ width: meta.width, height: meta.height }).toEqual({ width: 12, height: 8 });

    const taggedAvif = await sharp(await samplePng(16, 12))
      .avif({ quality: 60, effort: 0 })
      .withExif({ IFD0: { Artist: 'AVIF Owner', Copyright: 'AVIF Sample' } })
      .toBuffer();
    expect((await sharp(taggedAvif).metadata()).exif).toBeDefined();
    const avifOut = fileOutput(await runWebTool('remove-exif', [{ name: 'photo.avif', buffer: taggedAvif }], {}));
    expect(avifOut.filename).toBe('photo-no-exif.avif');
    expect(avifOut.mimeType).toBe('image/avif');
    const avifMeta = await sharp(avifOut.buffer).metadata();
    expect(avifMeta.exif).toBeUndefined();
    expect({ width: avifMeta.width, height: avifMeta.height }).toEqual({ width: 16, height: 12 });
  });
});

describe('utility media tools run on the media pipeline', () => {
  oracleTest('trims an audio file to the requested window', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-tool-audio-'));
    try {
      const inputPath = path.join(dir, 'tone.wav');
      execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', inputPath], { stdio: 'ignore' });
      const output = fileOutput(await runWebTool('trim-audio', [{ name: 'tone.wav', buffer: fs.readFileSync(inputPath) }], {
        trim: { start: 0.25, end: 0.75 },
      }));
      expect(output.filename).toBe('tone-trimmed.wav');
      const probePath = path.join(dir, 'trimmed.wav');
      fs.writeFileSync(probePath, output.buffer);
      const probe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', probePath], { encoding: 'utf8' })
      ) as { format: { duration: string } };
      expect(Number.parseFloat(probe.format.duration)).toBeCloseTo(0.5, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  oracleTest('trims a video file to the requested window', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-tool-video-'));
    try {
      const inputPath = path.join(dir, 'clip.mp4');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10:duration=1',
          '-c:v', 'libx264',
          inputPath,
        ],
        { stdio: 'ignore' }
      );
      const output = fileOutput(await runWebTool('trim-video', [{ name: 'clip.mp4', buffer: fs.readFileSync(inputPath) }], {
        trim: { start: 0.2, end: 0.7 },
      }));
      expect(output.filename).toBe('clip-trimmed.mp4');
      expect(output.mimeType).toBe('video/mp4');
      const probePath = path.join(dir, 'trimmed.mp4');
      fs.writeFileSync(probePath, output.buffer);
      const probe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', probePath], { encoding: 'utf8' })
      ) as { format: { duration: string } };
      expect(Number.parseFloat(probe.format.duration)).toBeCloseTo(0.5, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  oracleTest('uses lossless copy at start=0 and frame-accurate A/V-synced re-encode at non-keyframe cuts', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-tool-video-accurate-'));
    try {
      const inputPath = path.join(dir, 'gop60.mp4');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=4',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
          '-c:v', 'libx264', '-preset', 'veryfast', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-bf', '2',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
          inputPath,
        ],
        { stdio: 'ignore' }
      );
      const srcBuf = fs.readFileSync(inputPath);

      const headTrim = fileOutput(await runWebTool('trim-video', [{ name: 'gop60.mp4', buffer: srcBuf }], {
        trim: { start: 0, end: 2 },
      }));
      const headPath = path.join(dir, 'head.mp4');
      fs.writeFileSync(headPath, headTrim.buffer);
      const headProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', headPath], { encoding: 'utf8' })
      ) as { format: { duration: string }; streams: Array<{ codec_type: string; codec_name: string; start_time?: string; duration?: string }> };
      expect(Number.parseFloat(headProbe.format.duration)).toBeGreaterThanOrEqual(1.9);
      expect(Number.parseFloat(headProbe.format.duration)).toBeLessThanOrEqual(2.15);
      expect(headProbe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264')).toBe(true);
      expect(headProbe.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac')).toBe(true);

      // Non-keyframe cut (keyframes are at 0s and 2s): must not drift to 0s or 2s, and A/V must match duration tightly.
      const midTrim = fileOutput(await runWebTool('trim-video', [{ name: 'gop60.mp4', buffer: srcBuf }], {
        trim: { start: 0.75, end: 2.75 },
      }));
      const midPath = path.join(dir, 'mid.mp4');
      fs.writeFileSync(midPath, midTrim.buffer);
      const midProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', midPath], { encoding: 'utf8' })
      ) as { format: { duration: string }; streams: Array<{ codec_type: string; start_time?: string; duration?: string }> };
      const videoStream = midProbe.streams.find((s) => s.codec_type === 'video');
      const audioStream = midProbe.streams.find((s) => s.codec_type === 'audio');
      expect(Number.parseFloat(midProbe.format.duration)).toBeCloseTo(2.0, 1);
      expect(Number.parseFloat(videoStream?.duration ?? '0')).toBeCloseTo(2.0, 1);
      expect(Number.parseFloat(audioStream?.duration ?? '0')).toBeCloseTo(2.0, 1);
      expect(Math.abs(Number.parseFloat(videoStream?.start_time ?? '0'))).toBeLessThan(0.05);
      expect(Math.abs(Number.parseFloat(audioStream?.start_time ?? '0'))).toBeLessThan(0.05);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  oracleTest('extracts the audio track of a video as MP3', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-tool-extract-'));
    try {
      const inputPath = path.join(dir, 'clip.mp4');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10:duration=1',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
          '-c:v', 'libx264', '-c:a', 'aac', '-shortest',
          inputPath,
        ],
        { stdio: 'ignore' }
      );
      const output = fileOutput(await runWebTool('extract-audio', [{ name: 'clip.mp4', buffer: fs.readFileSync(inputPath) }], {
        extractAudio: { format: 'mp3' },
      }));
      expect(output.filename).toBe('clip.mp3');
      expect(output.mimeType).toBe('audio/mpeg');
      const probePath = path.join(dir, 'clip.mp3');
      fs.writeFileSync(probePath, output.buffer);
      const probe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', probePath], { encoding: 'utf8' })
      ) as { streams: Array<{ codec_type: string; codec_name: string }> };
      expect(probe.streams.some((stream) => stream.codec_type === 'audio' && stream.codec_name === 'mp3')).toBe(true);
      expect(probe.streams.some((stream) => stream.codec_type === 'video')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('utility tool AbortSignal forwarding, bounded file reads, cleanup, and metadata array cap', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('threads AbortSignal through runWebTool into dispatchEngine.convert and writeMetadata for all 7 utility tools', async () => {
    const controller = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    const png = await samplePng(4, 4);
    vi.spyOn(dispatchEngine, 'convert').mockImplementation(async (_buf, _src, _tgt, opts, outFilename) => {
      seenSignals.push(opts?.signal);
      return { buffer: Buffer.from('ok'), mimeType: 'application/octet-stream', size: 2, filename: outFilename };
    });
    const writeSpy = vi.spyOn(metadataWrite, 'writeMetadata').mockImplementation(async (_buf, filename, _edits, access) => {
      seenSignals.push(access?.signal);
      return { buffer: Buffer.from('ok'), filename, mimeType: 'image/png' };
    });

    await runWebTool('resize-image', [{ name: 'a.png', buffer: png }], { resize: { width: 2 } }, controller.signal);
    await runWebTool('crop-image', [{ name: 'a.png', buffer: png }], { crop: { width: 2, height: 2 } }, controller.signal);
    // JPEG/PNG/WebP take the synchronous lossless container block-stripper; TIFF uses the engine fallback with AbortSignal.
    await runWebTool('remove-exif', [{ name: 'a.tif', buffer: Buffer.from('tif') }], {}, controller.signal);
    const aborted = new AbortController();
    aborted.abort(new Error('lossless-strip-aborted'));
    await expect(runWebTool('remove-exif', [{ name: 'a.png', buffer: png }], {}, aborted.signal)).rejects.toThrow('lossless-strip-aborted');
    await runWebTool('trim-video', [{ name: 'a.mp4', buffer: Buffer.from('vid') }], { trim: { start: 0, end: 1 } }, controller.signal);
    await runWebTool('trim-audio', [{ name: 'a.mp3', buffer: Buffer.from('aud') }], { trim: { start: 0, end: 1 } }, controller.signal);
    await runWebTool('extract-audio', [{ name: 'a.mp4', buffer: Buffer.from('vid') }], { extractAudio: { format: 'mp3' } }, controller.signal);
    await runWebTool('edit-metadata', [{ name: 'a.png', buffer: png }], { metadata: { set: { Artist: 'QA' } } }, controller.signal);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(seenSignals).toHaveLength(7);
    for (const sig of seenSignals) {
      expect(sig).toBe(controller.signal);
    }
  });

  it('refuses oversized filePath results before readFile and deletes the temp file in finally', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-tool-oversize-'));
    try {
      const resizeTemp = path.join(dir, 'resize-oversize.png');
      const pkgTemp = path.join(dir, 'pkg-oversize.zip');
      const errTemp = path.join(dir, 'read-error.png');
      fs.writeFileSync(resizeTemp, 'x');
      fs.writeFileSync(pkgTemp, 'x');
      fs.writeFileSync(errTemp, 'x');

      const realStat = fs.promises.stat.bind(fs.promises);
      vi.spyOn(fs.promises, 'stat').mockImplementation(async (targetPath, ...rest) => {
        const s = await realStat(targetPath, ...rest);
        if (String(targetPath) === resizeTemp || String(targetPath) === pkgTemp) {
          return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { size: MAX_TOOL_OUTPUT_BYTES + 1 });
        }
        return s;
      });
      const readSpy = vi.spyOn(fs.promises, 'readFile');

      vi.spyOn(dispatchEngine, 'convert')
        .mockResolvedValueOnce({ buffer: Buffer.alloc(0), filePath: resizeTemp, mimeType: 'image/png', size: MAX_TOOL_OUTPUT_BYTES + 1, filename: 'photo-resized.png' })
        .mockResolvedValueOnce({ buffer: Buffer.alloc(0), filePath: pkgTemp, mimeType: 'application/zip', size: MAX_TOOL_OUTPUT_BYTES + 1, filename: 'clip-hls.zip' })
        .mockResolvedValueOnce({ buffer: Buffer.alloc(0), filePath: errTemp, mimeType: 'image/png', size: 1, filename: 'photo-resized.png' });

      await expect(runResizeImageTool(Buffer.from('in'), 'photo.png', 'png', { resize: { width: 10 } })).rejects.toBeInstanceOf(PayloadLimitError);
      expect(fs.existsSync(resizeTemp)).toBe(false);

      await expect(runMediaPackageTool(Buffer.from('in'), 'clip.mp4', 'mp4', { packaging: { format: 'hls' } })).rejects.toBeInstanceOf(PayloadLimitError);
      expect(fs.existsSync(pkgTemp)).toBe(false);
      expect(readSpy).not.toHaveBeenCalled();

      readSpy.mockRejectedValueOnce(new Error('disk read fault'));
      await expect(runResizeImageTool(Buffer.from('in'), 'photo.png', 'png', { resize: { width: 10 } })).rejects.toThrow('disk read fault');
      expect(fs.existsSync(errTemp)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps metadata array values to 64 items', () => {
    const refused: string[] = [];
    const refuse = (msg: string): never => {
      refused.push(msg);
      throw new Error(msg);
    };
    const ok = editMetadataOptionsOf(
      { Keywords: Array.from({ length: 64 }, (_, i) => `k${i}`) },
      { confirmEditRights: false },
      refuse
    );
    expect(ok.metadata?.set?.Keywords).toHaveLength(64);

    expect(() =>
      editMetadataOptionsOf(
        { Keywords: Array.from({ length: 65 }, (_, i) => `k${i}`) },
        { confirmEditRights: false },
        refuse
      )
    ).toThrow(/maximum of 64 items/);
    expect(refused).toHaveLength(1);
  });
});

describe('Batch 1 tools security hygiene, AbortSignal propagation, and format/OpenAPI consistency (policy 653)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts tif for image watermarks and ogg/opus for extract-audio, and documents watermarkImage in OpenAPI', async () => {
    expect(IMAGE_WATERMARK_FORMATS.has('tif')).toBe(true);
    const tiffInput = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 220, g: 220, b: 220 } } })
      .tiff()
      .toBuffer();
    const watermarkedTif = await applyImageWatermark(tiffInput, 'tif', { text: 'PROOF', opacity: 0.4 });
    const meta = await sharp(watermarkedTif).metadata();
    expect(meta.format).toBe('tiff');

    expect(EXTRACT_AUDIO_FORMATS.has('ogg')).toBe(true);
    expect(EXTRACT_AUDIO_FORMATS.has('opus')).toBe(true);
    expect(parseToolOptions('extract-audio', JSON.stringify({ extractAudio: { format: 'ogg' } }))).toEqual({
      extractAudio: { format: 'ogg' },
    });
    expect(parseToolOptions('extract-audio', JSON.stringify({ extractAudio: { format: 'opus' } }))).toEqual({
      extractAudio: { format: 'opus' },
    });

    const jobsMultipart = (internalToolPaths['/api/tools/jobs'].post.requestBody.content as Record<string, { schema: { properties: Record<string, unknown> } }>)['multipart/form-data'];
    expect(jobsMultipart.schema.properties).toHaveProperty('watermarkImage');
    const watermarkImagePath = (internalToolPaths as unknown as Record<string, { post: { requestBody: { content: Record<string, { schema: { properties: Record<string, unknown> } }> } } }>)['/api/tools/watermark-image'];
    expect(watermarkImagePath.post.requestBody.content['multipart/form-data'].schema.properties).toHaveProperty('watermarkImage');
  });

  it('drops toolJob from Redis job data on finish via DATA_DROPPED_ON_FINISH', async () => {
    const queue = new Queue<any, any>('test-tool-drop');
    const job = await enqueueConversionJob(
      queue,
      'web-tool-sync',
      {
        jobId: 'tool-drop-1',
        originalFilename: 'sign-pdf',
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        fileSize: 128,
        options: {},
        userId: 'user-1',
        toolJob: {
          tool: 'sign-pdf',
          options: { sign: { certificatePem: 'PEM', privateKeyPem: 'SECRET' } },
          storedRefs: [{ key: 'uploads/user-1/in.pdf', name: 'in.pdf' }],
        },
      },
      { jobId: 'tool-drop-1' },
      { tier: 'free', inputBytes: 128 }
    );
    expect(job.opts.removeDataOnFinish).toContain('toolJob');
    expect(finishedData(job.data, job.opts.removeDataOnFinish).toolJob).toBeUndefined();
  });

  it('propagates AbortSignal into applyImageWatermark, watermark-image, applyPdfWatermark, unlockPdf, and deflateRawInBlocks', async () => {
    const aborted = new AbortController();
    aborted.abort(new Error('aborted by test'));

    const png = await samplePng(16, 16);
    await expect(applyImageWatermark(png, 'png', { text: 'STOP' }, aborted.signal)).rejects.toThrow('aborted by test');
    await expect(
      runWebTool('watermark-image', [{ name: 'a.png', buffer: png }], { watermark: { text: 'STOP' } }, aborted.signal)
    ).rejects.toThrow('aborted by test');

    const pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([200, 200]);
    const pdfBytes = Buffer.from(await pdfDoc.save());
    const midAbort = new AbortController();
    vi.spyOn(pdfAccessMod, 'openPdfForEditing').mockImplementationOnce(async (buf) => {
      midAbort.abort(new Error('watermark loop aborted'));
      return buf;
    });
    await expect(
      applyPdfWatermark(pdfBytes, { text: 'CONFIDENTIAL' }, { signal: midAbort.signal })
    ).rejects.toThrow('watermark loop aborted');

    const unlockSignal = new AbortController().signal;
    vi.spyOn(pdfAccessMod, 'openPdfForUnlocking').mockResolvedValueOnce({ plain: pdfBytes, pageTreeLoops: true });
    const repairSpy = vi.spyOn(pageTreeMod, 'repairPageTree').mockResolvedValueOnce(pdfBytes);
    await unlockPdf(pdfBytes, { signal: unlockSignal });
    expect(repairSpy).toHaveBeenCalledWith(pdfBytes, { knownLooping: true, signal: unlockSignal });

    const payload = Buffer.alloc(600 * 1024, 0x41);
    await expect(deflateRawInBlocks(payload, 6, 128 * 1024, aborted.signal)).rejects.toThrow('aborted by test');
  });

  it('stages sync tool inputs concurrently (bounded to 8) while preserving exact storedRefs order in dispatchSyncWebTool', async () => {
    vi.spyOn(workerPresence, 'isQueueOnlyWebMode').mockReturnValue(true);
    vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);

    let inFlight = 0;
    let peakInFlight = 0;
    vi.spyOn(storageProvider, 'saveObject').mockImplementation(async (key, buffer, mimeType, filename) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return {
        key,
        buffer,
        mimeType,
        filename,
        size: buffer.length,
        etag: 'test-etag',
        uploadedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
    });
    vi.spyOn(storageProvider, 'deleteObject').mockResolvedValue(true);

    let capturedOrder: string[] = [];
    vi.spyOn(enqueueMod, 'enqueueConversionJob').mockImplementationOnce(async (_q, _name, data) => {
      capturedOrder = (data.toolJob?.storedRefs ?? []).map((r) => r.name);
      throw new Error('stop after staging');
    });

    const files = Array.from({ length: 12 }, (_, idx) => ({
      name: `doc-${idx + 1}.pdf`,
      buffer: Buffer.from(`%PDF-1.4 file ${idx + 1}`),
    }));

    await expect(
      dispatchSyncWebTool({
        tool: 'merge',
        files,
        options: {},
        userId: 'user-parallel',
        tier: 'pro',
      })
    ).rejects.toThrow('stop after staging');

    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(capturedOrder).toEqual(files.map((f) => f.name));
  });
});
