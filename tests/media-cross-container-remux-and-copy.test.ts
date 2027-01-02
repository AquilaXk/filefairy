import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { buildFfmpegArguments } from '../src/lib/conversions/media-ffmpeg-args';
import { openMediaInput } from '../src/lib/conversions/media-process';
import type { ConversionOptions } from '../src/lib/types';
import { UnsupportedOptionError } from '../src/lib/types';
import { getOracleToolPath } from './helpers/differential-oracle';
import { requireEncoders, runFfmpeg, sineInput, testPatternInput } from './helpers/ffmpeg-media-fixtures';
import { measureSsimPsnr, probeFile, withMediaFile } from './helpers/ffmpeg-measure';
import { skipWithoutTools } from './helpers/strict-skip';

const skip = skipWithoutTools('ffmpeg', 'ffprobe');
const TIMEOUT_MS = 120_000;
const ffmpeg = (): string => getOracleToolPath('ffmpeg') as string;
const ffprobe = (): string => getOracleToolPath('ffprobe') as string;

function decodeStatus(file: string): number | null {
  return spawnSync(ffmpeg(), ['-v', 'error', '-i', file, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-'], {
    timeout: TIMEOUT_MS,
  }).status;
}

describe('explicit codec copy option validation (fail-closed)', () => {
  const dummy = openMediaInput('/nonexistent/in.mp4', 'mp4');

  it('rejects video.codec copy combined with video re-encoding filters or rate control', async () => {
    const invalidCombos: ConversionOptions[] = [
      { video: { codec: 'copy' as never, scale: { width: 320, height: 240 } } },
      { video: { codec: 'copy' as never, fps: 24 } },
      { video: { codec: 'copy' as never, rotate: 90 } },
      { video: { codec: 'copy' as never, deinterlace: true } },
      { video: { codec: 'copy' as never, rateControl: { mode: 'crf', crf: 23 } } },
      { video: { codec: 'copy' as never, preset: 'fast' } },
      { videoCodec: 'copy' as never, videoResolution: '720p' },
      { videoCodec: 'copy' as never, aspectRatio: '16:9' },
      { videoCodec: 'copy' as never, subtitles: { mode: 'burn' } },
      { videoCodec: 'copy' as never, toneMap: 'bt2390' },
    ];
    for (const options of invalidCombos) {
      const err = await buildFfmpegArguments(dummy, '/tmp/out.mp4', 'mp4', options).catch((e: unknown) => e);
      expect(err, JSON.stringify(options)).toBeInstanceOf(UnsupportedOptionError);
      expect((err as Error).name, JSON.stringify(options)).toBe('UnsupportedOptionError');
      expect((err as Error).message, JSON.stringify(options)).toBe(
        "Video stream copy ('copy') cannot be combined with video filters, rate control, tone mapping, or re-encoding options."
      );
    }
  });

  it('rejects audio.codec copy combined with audio re-encoding options', async () => {
    const invalidCombos = [
      { audio: { codec: 'copy' as const, bitrateK: 128 } },
      { audio: { codec: 'copy' as const, channels: 2 as const } },
      { audio: { codec: 'copy' as const, sampleRate: 44100 } },
      { audio: { codec: 'copy' as const, volume: 80 } },
      { audio: { codec: 'copy' as const, loudness: {} } },
      { audio: { codec: 'copy' as const, dither: 'triangular' as const } },
      { audio: { codec: 'copy' as const }, audioBitrate: '192k' as const },
    ];
    for (const options of invalidCombos) {
      const err = await buildFfmpegArguments(dummy, '/tmp/out.mp4', 'mp4', options).catch((e: unknown) => e);
      expect(err, JSON.stringify(options)).toBeInstanceOf(UnsupportedOptionError);
      expect((err as Error).name, JSON.stringify(options)).toBe('UnsupportedOptionError');
      expect((err as Error).message, JSON.stringify(options)).toBe(
        "Audio stream copy ('copy') cannot be combined with audio bitrate, channel, sample rate, volume, loudness, or resampler options."
      );
    }
  });

  it('rejects video.codec copy on unsupported or audio-only containers', async () => {
    for (const target of ['mp3', 'wav', 'rm', 'rmvb', 'avi']) {
      const err = await buildFfmpegArguments(dummy, `/tmp/out.${target}`, target, { videoCodec: 'copy' as never }).catch((e: unknown) => e);
      expect(err, target).toBeInstanceOf(UnsupportedOptionError);
      expect((err as Error).name, target).toBe('UnsupportedOptionError');
      expect((err as Error).message, target).toBe(`Target container '${target}' does not support lossless video stream copy.`);
    }
  });
});

describe.skipIf(skip)('cross-container lossless remux, explicit codec copy, and lossless audio trim', () => {
  let workDir: string;
  let h264AacMp4: Buffer;
  let h264AacMkv: Buffer;
  let h264AacTs: Buffer;
  let h264AacFlv: Buffer;
  let vp9OpusWebm: Buffer;
  let wav5s: Buffer;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch3-remux-'));
    requireEncoders('libx264', 'aac', 'libvpx-vp9', 'libopus', 'libmp3lame', 'flac');
    h264AacMp4 = runFfmpeg(
      [
        ...testPatternInput({ width: 320, height: 240, fps: 25, seconds: 2 }),
        ...sineInput(44100, 2),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest',
      ],
      'mp4'
    );
    h264AacMkv = runFfmpeg(['-i', writeTmp('src.mp4', h264AacMp4), '-c', 'copy'], 'mkv');
    h264AacTs = runFfmpeg(['-i', path.join(workDir, 'src.mp4'), '-c', 'copy', '-f', 'mpegts'], 'ts');
    h264AacFlv = runFfmpeg(['-i', path.join(workDir, 'src.mp4'), '-c', 'copy', '-f', 'flv'], 'flv');
    vp9OpusWebm = runFfmpeg(
      [
        ...testPatternInput({ width: 160, height: 120, fps: 25, seconds: 1.5 }),
        ...sineInput(48000, 1.5),
        '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-b:a', '96k', '-shortest',
      ],
      'webm'
    );
    wav5s = runFfmpeg([...sineInput(44100, 5), '-c:a', 'pcm_s16le'], 'wav');
  }, TIMEOUT_MS);

  afterAll(() => {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  });

  function writeTmp(name: string, bytes: Buffer): string {
    const file = path.join(workDir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }

  it('remuxes mkv <-> mp4, mp4 -> mov, ts -> mp4 (with aac_adtstoasc), flv -> mp4/mkv, and webm -> mkv losslessly', async () => {
    const pairs: Array<{ name: string; src: string; tgt: string; bytes: Buffer; expectAdtsBsf: boolean; expectFastStart: boolean }> = [
      { name: 'mkv->mp4', src: 'mkv', tgt: 'mp4', bytes: h264AacMkv, expectAdtsBsf: false, expectFastStart: true },
      { name: 'mp4->mkv', src: 'mp4', tgt: 'mkv', bytes: h264AacMp4, expectAdtsBsf: false, expectFastStart: false },
      { name: 'mp4->mov', src: 'mp4', tgt: 'mov', bytes: h264AacMp4, expectAdtsBsf: false, expectFastStart: true },
      { name: 'ts->mp4', src: 'ts', tgt: 'mp4', bytes: h264AacTs, expectAdtsBsf: true, expectFastStart: true },
      { name: 'ts->mkv', src: 'ts', tgt: 'mkv', bytes: h264AacTs, expectAdtsBsf: true, expectFastStart: false },
      { name: 'flv->mp4', src: 'flv', tgt: 'mp4', bytes: h264AacFlv, expectAdtsBsf: true, expectFastStart: true },
      { name: 'flv->mkv', src: 'flv', tgt: 'mkv', bytes: h264AacFlv, expectAdtsBsf: true, expectFastStart: false },
      { name: 'webm->mkv', src: 'webm', tgt: 'mkv', bytes: vp9OpusWebm, expectAdtsBsf: false, expectFastStart: false },
    ];

    for (const pair of pairs) {
      const inFile = writeTmp(`remux-in-${pair.name.replace('->', '_')}.${pair.src}`, pair.bytes);
      const args = await buildFfmpegArguments(openMediaInput(inFile, pair.src), `/tmp/out.${pair.tgt}`, pair.tgt, {}, ffmpeg());
      expect(args, `${pair.name} -c:v copy`).toContain('copy');
      expect(args[args.indexOf('-c:v') + 1], pair.name).toBe('copy');
      expect(args[args.indexOf('-c:a') + 1], pair.name).toBe('copy');
      if (pair.expectAdtsBsf) {
        expect(args[args.indexOf('-bsf:a') + 1], pair.name).toBe('aac_adtstoasc');
      }
      if (pair.expectFastStart) {
        expect(args[args.indexOf('-movflags') + 1], pair.name).toBe('+faststart');
      }

      const converted = await convertFile(pair.bytes, pair.src, pair.tgt, {}, `clip.${pair.src}`);
      withMediaFile(converted.buffer, pair.tgt, (outFile) => {
        expect(decodeStatus(outFile), pair.name).toBe(0);
        const srcProbe = probeFile(ffprobe(), inFile);
        const outProbe = probeFile(ffprobe(), outFile);
        expect(outProbe.streams.map((s) => s.codec_name), pair.name).toEqual(srcProbe.streams.map((s) => s.codec_name));
        // Lossless remux preserves decoded frames bit-for-bit (SSIM = 1.0).
        expect(measureSsimPsnr(ffmpeg(), outFile, inFile).ssim, pair.name).toBeGreaterThanOrEqual(0.9999);
      });
    }
  }, TIMEOUT_MS);

  it('rejects incompatible explicit codec copy with UnsupportedOptionError', async () => {
    const mp4Path = writeTmp('incompatible-h264.mp4', h264AacMp4);
    const errH264Webm = await buildFfmpegArguments(openMediaInput(mp4Path, 'mp4'), '/tmp/out.webm', 'webm', { videoCodec: 'copy' as never }, ffmpeg()).catch((e: unknown) => e);
    expect(errH264Webm).toBeInstanceOf(UnsupportedOptionError);
    expect((errH264Webm as Error).name).toBe('UnsupportedOptionError');
    expect((errH264Webm as Error).message).toBe("Video codec 'h264' cannot be stream-copied into 'webm'.");

    const errAacWebm = await buildFfmpegArguments(openMediaInput(mp4Path, 'mp4'), '/tmp/out.webm', 'webm', { audio: { codec: 'copy' } }, ffmpeg()).catch((e: unknown) => e);
    expect(errAacWebm).toBeInstanceOf(UnsupportedOptionError);
    expect((errAacWebm as Error).name).toBe('UnsupportedOptionError');
    expect((errAacWebm as Error).message).toBe("Audio codec 'aac' cannot be stream-copied into 'webm'.");

    const webmPath = writeTmp('incompatible-vp9.webm', vp9OpusWebm);
    const errVp9Flv = await buildFfmpegArguments(openMediaInput(webmPath, 'webm'), '/tmp/out.flv', 'flv', { videoCodec: 'copy' as never }, ffmpeg()).catch((e: unknown) => e);
    expect(errVp9Flv).toBeInstanceOf(UnsupportedOptionError);
    expect((errVp9Flv as Error).name).toBe('UnsupportedOptionError');
    expect((errVp9Flv as Error).message).toBe("Video codec 'vp9' cannot be stream-copied into 'flv'.");
  }, TIMEOUT_MS);

  it('transcodes mp4 -> flv with -bf 0 by default instead of auto-remuxing B-frames, while keeping explicit video copy', async () => {
    const mp4Path = writeTmp('bframe-src.mp4', h264AacMp4);
    const autoArgs = await buildFfmpegArguments(openMediaInput(mp4Path, 'mp4'), '/tmp/out.flv', 'flv', {}, ffmpeg());
    expect(autoArgs[autoArgs.indexOf('-c:v') + 1]).toBe('libx264');
    expect(autoArgs[autoArgs.indexOf('-bf') + 1]).toBe('0');

    const copyArgs = await buildFfmpegArguments(
      openMediaInput(mp4Path, 'mp4'),
      '/tmp/out.flv',
      'flv',
      { videoCodec: 'copy' as never },
      ffmpeg()
    );
    expect(copyArgs[copyArgs.indexOf('-c:v') + 1]).toBe('copy');

    const converted = await convertFile(h264AacMp4, 'mp4', 'flv', {}, 'clip.mp4');
    withMediaFile(converted.buffer, 'flv', (outFile) => {
      expect(decodeStatus(outFile)).toBe(0);
      const inProbe = probeFile(ffprobe(), mp4Path);
      const outProbe = probeFile(ffprobe(), outFile);
      const outVideo = outProbe.streams.find((s) => s.codec_type === 'video') as { has_b_frames?: number } | undefined;
      expect(outVideo?.has_b_frames).toBe(0);
      const inDur = Number(inProbe.format.duration);
      const outDur = Number(outProbe.format.duration);
      expect(Math.min(inDur, outDur) / Math.max(inDur, outDur)).toBeGreaterThanOrEqual(0.97);
    });
  }, TIMEOUT_MS);

  it('supports hybrid explicit copy (video copy + audio re-encode)', async () => {
    const inFile = writeTmp('hybrid.mkv', h264AacMkv);
    const args = await buildFfmpegArguments(
      openMediaInput(inFile, 'mkv'),
      '/tmp/hybrid.mp4',
      'mp4',
      { videoCodec: 'copy' as never, audio: { codec: 'aac', bitrateK: 96 } },
      ffmpeg()
    );
    expect(args[args.indexOf('-c:v') + 1]).toBe('copy');
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
    expect(args[args.indexOf('-b:a') + 1]).toBe('96k');

    const result = await convertFile(
      h264AacMkv,
      'mkv',
      'mp4',
      { videoCodec: 'copy' as never, audio: { codec: 'aac', bitrateK: 96 } },
      'hybrid.mkv'
    );
    withMediaFile(result.buffer, 'mp4', (outFile) => {
      expect(decodeStatus(outFile)).toBe(0);
      expect(measureSsimPsnr(ffmpeg(), outFile, inFile).ssim).toBeGreaterThanOrEqual(0.9999);
    });
  }, TIMEOUT_MS);

  it('trims audio-only containers losslessly with -c:a copy at both zero and non-zero start times', async () => {
    const wavPath = writeTmp('trim-5s.wav', wav5s);
    const audioFixtures: Array<{ ext: string; bytes: Buffer }> = [
      { ext: 'mp3', bytes: runFfmpeg(['-i', wavPath, '-c:a', 'libmp3lame', '-q:a', '2'], 'mp3') },
      { ext: 'm4a', bytes: runFfmpeg(['-i', wavPath, '-c:a', 'aac', '-b:a', '128k', '-f', 'ipod'], 'm4a') },
      { ext: 'aac', bytes: runFfmpeg(['-i', wavPath, '-c:a', 'aac', '-b:a', '128k', '-f', 'adts'], 'aac') },
      { ext: 'ogg', bytes: runFfmpeg(['-i', wavPath, '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg'], 'ogg') },
      { ext: 'opus', bytes: runFfmpeg(['-i', wavPath, '-c:a', 'libopus', '-b:a', '128k'], 'opus') },
    ];

    for (const fixture of audioFixtures) {
      const srcPath = writeTmp(`trim-src.${fixture.ext}`, fixture.bytes);
      for (const trim of [{ start: 0, end: 2 }, { start: 1.5, end: 3.5 }]) {
        const args = await buildFfmpegArguments(
          openMediaInput(srcPath, fixture.ext),
          `/tmp/trimmed.${fixture.ext}`,
          fixture.ext,
          { trim },
          ffmpeg()
        );
        expect(args[args.indexOf('-c:a') + 1], `${fixture.ext} ${JSON.stringify(trim)}`).toBe('copy');

        const result = await convertFile(fixture.bytes, fixture.ext, fixture.ext, { trim }, `sample.${fixture.ext}`);
        withMediaFile(result.buffer, fixture.ext, (outFile) => {
          expect(decodeStatus(outFile), `${fixture.ext} ${JSON.stringify(trim)}`).toBe(0);
          const duration = Number(probeFile(ffprobe(), outFile).format.duration);
          expect(Math.abs(duration - 2.0), `${fixture.ext} ${JSON.stringify(trim)} dur=${duration}`).toBeLessThan(0.15);
        });
      }
    }

    // Raw FLAC trim must re-encode so STREAMINFO total_samples reflects the trimmed 2.0 s length,
    // and explicit audio.codec='copy' + trim on FLAC fails closed.
    const flacBytes = runFfmpeg(['-i', wavPath, '-c:a', 'flac'], 'flac');
    const flacPath = writeTmp('trim-src.flac', flacBytes);
    await expect(
      buildFfmpegArguments(openMediaInput(flacPath, 'flac'), '/tmp/trimmed.flac', 'flac', { trim: { start: 1.5, end: 3.5 }, audio: { codec: 'copy' } }, ffmpeg())
    ).rejects.toBeInstanceOf(UnsupportedOptionError);
    const trimmedFlac = await convertFile(flacBytes, 'flac', 'flac', { trim: { start: 1.5, end: 3.5 } }, 'sample.flac');
    withMediaFile(trimmedFlac.buffer, 'flac', (outFile) => {
      const duration = Number(probeFile(ffprobe(), outFile).format.duration);
      expect(Math.abs(duration - 2.0)).toBeLessThan(0.1);
    });
  }, TIMEOUT_MS);

  it('remuxes ADTS AAC to M4A losslessly with aac_adtstoasc and faststart', async () => {
    const wavPath = writeTmp('adts-src.wav', wav5s);
    const adtsAac = runFfmpeg(['-i', wavPath, '-c:a', 'aac', '-b:a', '128k', '-f', 'adts'], 'aac');
    const aacPath = writeTmp('adts-src.aac', adtsAac);
    const args = await buildFfmpegArguments(openMediaInput(aacPath, 'aac'), '/tmp/out.m4a', 'm4a', {}, ffmpeg());
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
    expect(args[args.indexOf('-bsf:a') + 1]).toBe('aac_adtstoasc');
    expect(args[args.indexOf('-movflags') + 1]).toBe('+faststart');

    const result = await convertFile(adtsAac, 'aac', 'm4a', {}, 'clip.aac');
    withMediaFile(result.buffer, 'm4a', (outFile) => {
      expect(decodeStatus(outFile)).toBe(0);
      const probed = probeFile(ffprobe(), outFile);
      expect(probed.streams[0].codec_name).toBe('aac');
      expect(Math.abs(Number(probed.format.duration) - 5.0)).toBeLessThan(0.15);
    });
  }, TIMEOUT_MS);
});
