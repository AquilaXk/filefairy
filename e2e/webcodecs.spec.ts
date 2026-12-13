import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  captureAnchorDownload,
  trackRuntimeErrors,
  uploadFileAndStartConvert,
} from './helpers';

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
}

interface FfprobeReport {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    format_name?: string;
  };
}

let tempDir = '';
let sampleMp4 = '';
let sampleMp4VideoOnly = '';
let sampleWav = '';
let sampleRefAudioPcm = '';
let sampleWavRefAudioPcm = '';

function requireMediaTools(): void {
  for (const bin of ['ffmpeg', 'ffprobe']) {
    const res = spawnSync(bin, ['-version'], { encoding: 'utf-8' });
    if (res.status !== 0) {
      throw new Error(`Required media oracle tool "${bin}" is unavailable in PATH`);
    }
  }
}

function readFfprobe(filePath: string): FfprobeReport {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=duration,format_name', '-of', 'json', filePath],
    { encoding: 'utf-8' }
  );
  return JSON.parse(out) as FfprobeReport;
}

function decodeAudioFloat32(filePath: string): Float32Array {
  const raw = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'],
    { maxBuffer: 16 * 1024 * 1024 }
  );
  return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
}

function measureAudioSnrDb(reference: Float32Array, testSignal: Float32Array): number {
  const maxLag = 4800; // up to 100 ms encoder lookahead / priming offset
  const minOverlap = Math.min(reference.length, testSignal.length) - maxLag;
  if (minOverlap < 4800) {
    throw new Error(`Decoded audio too short for alignment (${reference.length} vs ${testSignal.length})`);
  }
  let bestSnrDb = -Infinity;
  for (let lag = 0; lag <= maxLag; lag += 1) {
    let signalPower = 0;
    let noisePower = 0;
    const len = Math.min(reference.length, testSignal.length - lag);
    for (let i = 2400; i < len - 2400; i += 1) {
      const refSample = reference[i];
      const diff = refSample - testSignal[i + lag];
      signalPower += refSample * refSample;
      noisePower += diff * diff;
    }
    const snrDb = noisePower === 0 ? 100 : 10 * Math.log10(signalPower / noisePower);
    if (snrDb > bestSnrDb) bestSnrDb = snrDb;
  }
  return bestSnrDb;
}

function measureVideoSsim(distortedPath: string, referencePath: string): number {
  const res = spawnSync(
    'ffmpeg',
    ['-i', distortedPath, '-i', referencePath, '-lavfi', 'ssim', '-f', 'null', '-'],
    { encoding: 'utf-8' }
  );
  expect(res.status, res.stderr).toBe(0);
  const match = /All:([0-9.]+)/.exec(res.stderr);
  expect(match, `Missing SSIM All score in ffmpeg output: ${res.stderr}`).not.toBeNull();
  return Number(match![1]);
}

function hasFourCc(bytes: Buffer, tag: string): boolean {
  return bytes.includes(Buffer.from(tag, 'ascii'));
}

test.describe('Real Chromium WebCodecs L1 media conversions', () => {
  test.beforeAll(() => {
    requireMediaTools();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-webcodecs-e2e-'));
    sampleMp4 = path.join(tempDir, 'sample-h264.mp4');
    sampleMp4VideoOnly = path.join(tempDir, 'sample-h264-video-only.mp4');
    sampleWav = path.join(tempDir, 'sample.wav');
    sampleRefAudioPcm = path.join(tempDir, 'sample-ref.f32');
    sampleWavRefAudioPcm = path.join(tempDir, 'sample-wav-ref.f32');

    execFileSync(
      'ffmpeg',
      [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15',
        '-c:a', 'aac', '-ac', '2', '-b:a', '128k',
        '-shortest', sampleMp4,
      ],
      { encoding: 'utf-8' }
    );

    execFileSync(
      'ffmpeg',
      [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15',
        '-an', sampleMp4VideoOnly,
      ],
      { encoding: 'utf-8' }
    );

    execFileSync(
      'ffmpeg',
      [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-ac', '2', '-c:a', 'pcm_s16le', sampleWav,
      ],
      { encoding: 'utf-8' }
    );

    fs.writeFileSync(sampleRefAudioPcm, Buffer.from(decodeAudioFloat32(sampleMp4).buffer));
    fs.writeFileSync(sampleWavRefAudioPcm, Buffer.from(decodeAudioFloat32(sampleWav).buffer));
  });

  test.afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('converts H.264 + AAC MP4 to VP9/AV1 + Opus WebM in browser with ffprobe, SSIM >= 0.95, and audio SNR >= 20 dB', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    let serverConvertCalls = 0;
    await page.route('**/api/convert**', async (route) => {
      serverConvertCalls += 1;
      await route.abort();
    });

    await page.goto('/mp4-to-webm');
    await uploadFileAndStartConvert(page, sampleMp4);
    const { bytes } = await captureAnchorDownload(page, page.locator('a[download]').first());
    expect(serverConvertCalls, 'MP4->WebM must run via browser WebCodecs without /api/convert fallback').toBe(0);

    const outPath = path.join(tempDir, 'out.webm');
    fs.writeFileSync(outPath, bytes);

    const report = readFfprobe(outPath);
    const videoCodec = report.streams?.find((s) => s.codec_type === 'video')?.codec_name;
    const audioCodec = report.streams?.find((s) => s.codec_type === 'audio')?.codec_name;
    expect(['vp9', 'av1']).toContain(videoCodec);
    expect(audioCodec).toBe('opus');

    const srcDuration = Number(readFfprobe(sampleMp4).format?.duration);
    const outDuration = Number(report.format?.duration);
    expect(Math.abs(outDuration - srcDuration)).toBeLessThanOrEqual(1 / 30 + 0.04);

    const ssim = measureVideoSsim(outPath, sampleMp4);
    expect(ssim).toBeGreaterThanOrEqual(0.95);

    const refRaw = fs.readFileSync(sampleRefAudioPcm);
    const refFloat = new Float32Array(refRaw.buffer, refRaw.byteOffset, Math.floor(refRaw.byteLength / 4));
    const outFloat = decodeAudioFloat32(outPath);
    const snrDb = measureAudioSnrDb(refFloat, outFloat);
    expect(snrDb).toBeGreaterThanOrEqual(20);
    tracker.assertClean();
  });

  test('converts H.264 MP4 to MP4 with VP9 (vp09 + vpcC) in browser and decodes cleanly with ffmpeg', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    let serverConvertCalls = 0;
    await page.route('**/api/convert**', async (route) => {
      serverConvertCalls += 1;
      await route.abort();
    });

    await page.goto('/mp4-to-mp4');
    await uploadFileAndStartConvert(page, sampleMp4VideoOnly, { targetFormat: 'mp4', videoCodec: 'vp9' });
    const { bytes } = await captureAnchorDownload(page, page.locator('a[download]').first());
    expect(serverConvertCalls, 'MP4->MP4 (VP9) must run via browser WebCodecs without /api/convert fallback').toBe(0);

    expect(hasFourCc(bytes, 'vp09')).toBe(true);
    expect(hasFourCc(bytes, 'vpcC')).toBe(true);

    const outPath = path.join(tempDir, 'out-vp9.mp4');
    fs.writeFileSync(outPath, bytes);
    const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', outPath, '-f', 'null', '-'], { encoding: 'utf-8' });
    expect(decode.status, decode.stderr).toBe(0);
    const report = readFfprobe(outPath);
    expect(report.streams?.some((s) => s.codec_type === 'video' && s.codec_name === 'vp9')).toBe(true);
    tracker.assertClean();
  });

  test('converts WAV to Ogg Opus in browser with OggS, OpusHead, ffprobe opus, and audio SNR >= 20 dB', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    let serverConvertCalls = 0;
    await page.route('**/api/convert**', async (route) => {
      serverConvertCalls += 1;
      await route.abort();
    });

    await page.goto('/wav-to-opus');
    await uploadFileAndStartConvert(page, sampleWav);
    const { bytes } = await captureAnchorDownload(page, page.locator('a[download]').first());
    expect(serverConvertCalls, 'WAV->OPUS must run via browser WebCodecs without /api/convert fallback').toBe(0);

    expect(bytes.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(hasFourCc(bytes, 'OpusHead')).toBe(true);

    const outPath = path.join(tempDir, 'out.opus');
    fs.writeFileSync(outPath, bytes);
    const report = readFfprobe(outPath);
    expect(report.streams?.some((s) => s.codec_type === 'audio' && s.codec_name === 'opus')).toBe(true);

    const refRaw = fs.readFileSync(sampleWavRefAudioPcm);
    const refFloat = new Float32Array(refRaw.buffer, refRaw.byteOffset, Math.floor(refRaw.byteLength / 4));
    const outFloat = decodeAudioFloat32(outPath);
    const snrDb = measureAudioSnrDb(refFloat, outFloat);
    expect(snrDb).toBeGreaterThanOrEqual(20);
    tracker.assertClean();
  });

  test('converts WAV to M4A with ftyp M4A, esds box, and AAC in MP4 (WebCodecs L1 when AAC encoder exists, else live L4 fallback)', async ({ page }) => {
    const tracker = trackRuntimeErrors(page);
    await page.goto('/wav-to-m4a');

    // Open-source Linux Chromium has no platform AAC AudioEncoder (unlike macOS/Windows), so tier-router fails closed to L4.
    const aacEncoderSupported = await page.evaluate(async () => {
      if (typeof AudioEncoder === 'undefined' || typeof AudioEncoder.isConfigSupported !== 'function') return false;
      try {
        const res = await AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2',
          sampleRate: 44100,
          numberOfChannels: 2,
          bitrate: 128_000,
        });
        return Boolean(res.supported);
      } catch {
        return false;
      }
    });

    let serverConvertCalls = 0;
    const serverStatuses: number[] = [];
    if (aacEncoderSupported) {
      await page.route('**/api/convert**', async (route) => {
        serverConvertCalls += 1;
        await route.abort();
      });
    } else {
      page.on('response', (res) => {
        if (res.request().method() === 'POST' && res.url().endsWith('/api/convert')) {
          serverConvertCalls += 1;
          serverStatuses.push(res.status());
        }
      });
    }

    await uploadFileAndStartConvert(page, sampleWav);
    const { bytes } = await captureAnchorDownload(page, page.locator('a[download]').first());
    if (aacEncoderSupported) {
      expect(serverConvertCalls, 'WAV->M4A must run via browser WebCodecs when AAC AudioEncoder is supported').toBe(0);
    } else {
      expect(serverConvertCalls, 'WAV->M4A must fall back cleanly to live POST /api/convert when browser lacks AAC AudioEncoder').toBe(1);
      expect(serverStatuses).toEqual([200]);
    }

    expect(bytes.subarray(4, 12).toString('ascii')).toBe('ftypM4A ');
    expect(hasFourCc(bytes, 'esds')).toBe(true);

    const outPath = path.join(tempDir, 'out.m4a');
    fs.writeFileSync(outPath, bytes);
    const report = readFfprobe(outPath);
    expect(report.format?.format_name).toContain('mp4');
    expect(report.streams?.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac')).toBe(true);
    tracker.assertClean();
  });
});
