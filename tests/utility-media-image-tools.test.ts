import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { getFfmpegPath, getFfprobePath } from '../src/lib/conversions/media';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { parseToolOptions, runWebTool } from '../src/lib/tools/web-tools';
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

  it('requires both crop dimensions and ignores extra fit input', () => {
    expect(parseToolOptions('crop-image', JSON.stringify({ crop: { width: 300, height: 200, fit: 'fill' } }))).toEqual({
      crop: { width: 300, height: 200 },
    });
    expect(() => parseToolOptions('crop-image', JSON.stringify({ width: 300 }))).toThrow(/width and a height/);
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
    expect(() => parseToolOptions('extract-audio', JSON.stringify({ format: 'ogg' }))).toThrow(/must be one of/);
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

  it('removes EXIF metadata from a JPEG', async () => {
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
