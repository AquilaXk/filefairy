import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFfmpegArguments, probeSupportedEncoders } from '../src/lib/conversions/media-ffmpeg-args';
import { openMediaInput } from '../src/lib/conversions/media-process';
import { convertMedia, getFfmpegPath, getFfprobePath } from '../src/lib/conversions/media';
import { InvalidMediaOptionError } from '../src/lib/types';
import { oracleTest } from './helpers/oracle-test';

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

describe('FFmpeg animated image targets (webp/gif) and 22 non-core video targets (policy 653)', () => {
  it('builds mts -> webp animated WebP arguments with -an, libwebp_anim, and video filters without -c:a aac', async () => {
    const args = await buildFfmpegArguments(
      openMediaInput('/nonexistent/clip.mts', 'mts'),
      '/tmp/out.webp',
      'webp',
      { video: { scale: { width: 320 }, fps: 10 } }
    );
    expect(args).toContain('-an');
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('aac');
    expect(flagValue(args, '-c:v')).toBe('libwebp_anim');
    expect(flagValue(args, '-compression_level')).toBe('2');
    expect(flagValue(args, '-quality')).toBe('75');
    expect(flagValue(args, '-loop')).toBe('0');
    const vf = flagValue(args, '-vf') ?? '';
    expect(vf).toContain('scale=320:-1:force_original_aspect_ratio=decrease');
    expect(vf).toContain('fps=10');
  });

  it('builds mp4 -> gif palette arguments with -an, bounded palettegen/paletteuse, and video filters without -c:a aac', async () => {
    const args = await buildFfmpegArguments(
      openMediaInput('/nonexistent/clip.mp4', 'mp4'),
      '/tmp/out.gif',
      'gif',
      { video: { scale: { width: 480 }, fps: 12 } }
    );
    expect(args).toContain('-an');
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('aac');
    expect(flagValue(args, '-loop')).toBe('0');
    expect(flagValue(args, '-vf')).toBe(
      'scale=480:-1:force_original_aspect_ratio=decrease,fps=12,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3'
    );
  });

  it('builds mp4 -> flv arguments with H.264/AAC, -bf 0, scale/fps filters, and CRF rate control', async () => {
    const args = await buildFfmpegArguments(
      openMediaInput('/nonexistent/clip.mp4', 'mp4'),
      '/tmp/out.flv',
      'flv',
      { video: { scale: { width: 640 }, fps: 24, rateControl: { mode: 'crf', crf: 21 } } }
    );
    expect(flagValue(args, '-c:v')).toBe('libx264');
    expect(flagValue(args, '-crf')).toBe('21');
    expect(flagValue(args, '-bf')).toBe('0');
    expect(flagValue(args, '-c:a')).toBe('aac');
    const vf = flagValue(args, '-vf') ?? '';
    expect(vf).toContain('scale=640:-1:force_original_aspect_ratio=decrease');
    expect(vf).toContain('fps=24');
  });

  it('builds mp4 -> wmv arguments with wmv2/wmav2, scale/fps filters, and VBR bitrate control', async () => {
    const args = await buildFfmpegArguments(
      openMediaInput('/nonexistent/clip.mp4', 'mp4'),
      '/tmp/out.wmv',
      'wmv',
      { video: { scale: { width: 640 }, fps: 25, rateControl: { mode: 'vbr', bitrateK: 1200 } } }
    );
    expect(flagValue(args, '-c:v')).toBe('wmv2');
    expect(flagValue(args, '-b:v')).toBe('1200k');
    expect(flagValue(args, '-c:a')).toBe('wmav2');
    const vf = flagValue(args, '-vf') ?? '';
    expect(vf).toContain('scale=640:-1:force_original_aspect_ratio=decrease');
    expect(vf).toContain('fps=25');
  });

  it.each([
    ['flv', 'libx264', 'aac'],
    ['wmv', 'wmv2', 'wmav2'],
    ['3gp', 'libx264', 'aac'],
    ['3gpp', 'libx264', 'aac'],
    ['3g2', 'libx264', 'aac'],
    ['m4v', 'libx264', 'aac'],
    ['ts', 'libx264', 'aac'],
    ['m2ts', 'libx264', 'aac'],
    ['mts', 'libx264', 'aac'],
    ['ogv', 'libtheora', 'libvorbis'],
    ['mpg', 'mpeg2video', 'mp2'],
    ['mpeg', 'mpeg2video', 'mp2'],
    ['vob', 'mpeg2video', 'mp2'],
    ['mod', 'mpeg2video', 'mp2'],
    ['asf', 'wmv2', 'wmav2'],
    ['f4v', 'libx264', 'aac'],
    ['mxf', 'mpeg2video', 'pcm_s16le'],
    ['rm', 'rv10', 'ac3'],
    ['rmvb', 'rv20', 'ac3'],
    ['nut', 'libx264', 'aac'],
    ['wtv', 'mpeg2video', 'mp2'],
    ['dvr', 'wmv2', 'wmav2'],
    ['dv', 'dvvideo', 'pcm_s16le'],
    ['swf', 'flv1', 'libmp3lame'],
  ] as const)('honors video.scale, video.fps, and native codecs on non-core video target %s', async (target, expectedVideo, expectedAudio) => {
    const args = await buildFfmpegArguments(
      openMediaInput('/nonexistent/clip.mp4', 'mp4'),
      `/tmp/out.${target}`,
      target,
      { video: { scale: { width: 320 }, fps: 15 } }
    );
    expect(flagValue(args, '-vf'), target).toBe(
      'scale=320:-1:force_original_aspect_ratio=decrease,fps=15,scale=trunc(iw/2)*2:trunc(ih/2)*2'
    );
    expect(flagValue(args, '-c:v'), target).toBe(expectedVideo);
    expect(flagValue(args, '-c:a'), target).toBe(expectedAudio);
  });

  it('rejects explicit channel counts above 2 or sample rates above 48 kHz on wmv, asf, and dvr targets', async () => {
    for (const target of ['wmv', 'asf', 'dvr'] as const) {
      const chErr = await buildFfmpegArguments(
        openMediaInput('/nonexistent/clip.mts', 'mts'),
        `/tmp/out.${target}`,
        target,
        { audio: { channels: 6 } }
      ).catch((e: unknown) => e);
      expect(chErr, `${target} channels`).toBeInstanceOf(InvalidMediaOptionError);
      expect((chErr as Error).message, `${target} channels`).toBe(
        `The '${target}' target supports at most 2 audio channels, but 6 would be written; request fewer channels or a downmix.`
      );

      const srErr = await buildFfmpegArguments(
        openMediaInput('/nonexistent/clip.mts', 'mts'),
        `/tmp/out.${target}`,
        target,
        { audio: { sampleRate: 96000 } }
      ).catch((e: unknown) => e);
      expect(srErr, `${target} sampleRate`).toBeInstanceOf(InvalidMediaOptionError);
      expect((srErr as Error).message, `${target} sampleRate`).toBe(
        `The '${target}' target supports sample rates up to 48000 Hz, but 96000 Hz was requested.`
      );
    }
  });

  oracleTest('transcodes real video with audio to animated gif, flv, wmv (and webp when libwebp_anim is compiled) via FFmpeg', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-ffmpeg-batch1-'));
    try {
      const mp4Path = path.join(dir, 'clip.mp4');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=0.6',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
          mp4Path,
        ],
        { stdio: 'ignore' }
      );
      const mp4Bytes = fs.readFileSync(mp4Path);

      if (probeSupportedEncoders(ffmpeg).has('libwebp_anim')) {
        const webpRes = await convertMedia(mp4Bytes, 'mp4', 'webp', { video: { scale: { width: 64 }, fps: 8 } }, 'clip.mp4');
        expect(webpRes.buffer.subarray(0, 4).toString('ascii')).toBe('RIFF');
        expect(webpRes.buffer.subarray(8, 12).toString('ascii')).toBe('WEBP');
      }

      const gifRes = await convertMedia(mp4Bytes, 'mp4', 'gif', { video: { scale: { width: 64 }, fps: 8 } }, 'clip.mp4');
      expect(gifRes.buffer.subarray(0, 6).toString('ascii')).toBe('GIF89a');

      const flvRes = await convertMedia(mp4Bytes, 'mp4', 'flv', { video: { scale: { width: 64 }, fps: 10 } }, 'clip.mp4');
      const flvPath = path.join(dir, 'out.flv');
      fs.writeFileSync(flvPath, flvRes.buffer);
      const flvProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', flvPath], { encoding: 'utf8' })
      ) as { streams: Array<{ codec_type: string; width?: number }> };
      expect(flvProbe.streams.find((s) => s.codec_type === 'video')?.width).toBe(64);

      const wmvRes = await convertMedia(mp4Bytes, 'mp4', 'wmv', { video: { scale: { width: 64 }, fps: 10 } }, 'clip.mp4');
      const wmvPath = path.join(dir, 'out.wmv');
      fs.writeFileSync(wmvPath, wmvRes.buffer);
      const wmvProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', wmvPath], { encoding: 'utf8' })
      ) as { streams: Array<{ codec_type: string; width?: number }> };
      expect(wmvProbe.streams.find((s) => s.codec_type === 'video')?.width).toBe(64);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  oracleTest('downmixes 5.1 surround video to stereo wmav2 for wmv and avoids negative-DTS FLV failure on 5 fps video (policy 659)', ['ffmpeg', 'ffprobe'], async () => {
    const ffmpeg = getFfmpegPath()!;
    const ffprobe = getFfprobePath()!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-policy659-'));
    try {
      const mtsPath = path.join(dir, 'surround51.mts');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25:duration=1.2',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2,aformat=channel_layouts=5.1(side)',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '384k', '-f', 'mpegts',
          mtsPath,
        ],
        { stdio: 'ignore' }
      );
      const wmvArgs = await buildFfmpegArguments(openMediaInput(mtsPath, 'mts'), path.join(dir, 'out.wmv'), 'wmv', {}, ffmpeg);
      expect(flagValue(wmvArgs, '-filter:a')).toContain('aresample=ochl=stereo:rematrix_maxval=1.0');
      const wmvRes = await convertMedia(fs.readFileSync(mtsPath), 'mts', 'wmv', {}, 'surround51.mts');
      const wmvPath = path.join(dir, 'out.wmv');
      fs.writeFileSync(wmvPath, wmvRes.buffer);
      const wmvProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_streams', wmvPath], { encoding: 'utf8' })
      ) as { streams: Array<{ codec_type: string; codec_name?: string; channels?: number }> };
      const wmvAudio = wmvProbe.streams.find((s) => s.codec_type === 'audio');
      expect(wmvAudio?.codec_name).toBe('wmav2');
      expect(wmvAudio?.channels).toBe(2);

      const lowFpsPath = path.join(dir, 'lowfps.mov');
      execFileSync(
        ffmpeg,
        [
          '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=2.0',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2.0',
          '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'mov',
          lowFpsPath,
        ],
        { stdio: 'ignore' }
      );
      const flvRes = await convertMedia(fs.readFileSync(lowFpsPath), 'mov', 'flv', {}, 'lowfps.mov');
      const flvPath = path.join(dir, 'lowfps.flv');
      fs.writeFileSync(flvPath, flvRes.buffer);
      const flvProbe = JSON.parse(
        execFileSync(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_format', flvPath], { encoding: 'utf8' })
      ) as { format: { duration?: string } };
      const flvDur = Number(flvProbe.format.duration);
      expect(Math.min(flvDur, 2.0) / Math.max(flvDur, 2.0)).toBeGreaterThanOrEqual(0.95);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
