import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { rewrapContainerFor, rewrapStreamArgs } from '../src/lib/conversions/media-ffmpeg-rewrap';
import type { InputStream } from '../src/lib/conversions/media-ffprobe';
import { getOracleToolPath } from './helpers/differential-oracle';
import { requireEncoders, runFfmpeg, sineInput, testPatternInput } from './helpers/ffmpeg-media-fixtures';
import { probeFile, withMediaFile } from './helpers/ffmpeg-measure';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipWithoutTools } from './helpers/strict-skip';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { ConversionFailedError } from '../src/lib/types';

/**
 * A file converted to its own format is written again into its own container. These containers failed before: their
 * extension is no FFmpeg muxer name (`.3gpp`, `.dvr`, `.mod`, `.rmvb`), or the AAC audio the transcode picked is refused by
 * the muxer (MPEG program stream, Ogg, RealMedia) or cannot be decoded from the file (RealMedia `.rm`, Windows recorded TV). The oracle is ffprobe on the output: the container it names, the codecs
 * of its streams and the length of the sound or picture against the input.
 */

const skip = skipWithoutTools('ffmpeg', 'ffprobe');
const TIMEOUT_MS = 120_000;
const DURATION_TOLERANCE_SECONDS = 0.5;

const ffprobe = (): string => getOracleToolPath('ffprobe') as string;
const ffmpeg = (): string => getOracleToolPath('ffmpeg') as string;

interface Facts {
  container: string;
  codecs: string[];
  duration: number;
}

function factsOf(bytes: Uint8Array, extension: string): Facts {
  return withMediaFile(bytes, extension, (file) => {
    const probed = probeFile(ffprobe(), file);
    return {
      container: probed.format.format_name,
      codecs: probed.streams.map((stream) => stream.codec_name ?? ''),
      duration: Number(probed.format.duration ?? 0),
    };
  });
}

/** Frames a player reads from the first video stream; a copied stream whose packets FFmpeg dropped reads as zero. */
function videoFrameCount(bytes: Uint8Array, extension: string): number {
  return withMediaFile(bytes, extension, (file) => {
    const probed = spawnSync(
      ffprobe(),
      ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'default=nw=1:nk=1', file],
      { encoding: 'utf-8', timeout: TIMEOUT_MS }
    );
    return Number(probed.stdout.trim());
  });
}

/**
 * ffmpeg's exit status for decoding the first seconds of every stream. The corpus files are pieces cut out of longer files
 * and their own streams report decode warnings, so the status is the oracle, not the silence of stderr.
 */
function decodeStatus(file: string): number | null {
  return spawnSync(ffmpeg(), ['-v', 'error', '-i', file, '-t', '3', '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-'], { timeout: TIMEOUT_MS }).status;
}

async function rewrap(bytes: Buffer, format: string): Promise<Buffer> {
  const converted = await convertFile(bytes, format, format, {}, `sample.${format}`);
  return converted.buffer;
}

function expectRewritten(output: Facts, container: string, codecs: readonly string[]): void {
  expect(output.container).toContain(container);
  expect(output.codecs).toEqual(codecs);
}

/** The header length of a generated input is true; the corpus files are cut pieces whose headers state the length of the whole film. */
function expectSameLength(source: Facts, output: Facts): void {
  expect(Math.abs(output.duration - source.duration)).toBeLessThan(DURATION_TOLERANCE_SECONDS);
}

const mobile = (): Buffer => {
  requireEncoders('mpeg4', 'aac');
  return runFfmpeg(
    [...testPatternInput({ width: 320, height: 240, fps: 15, seconds: 2 }), ...sineInput(44100, 2), '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest'],
    'mp4'
  );
};

describe.skipIf(skip)('a same-format conversion writes the container again', () => {
  it('3gpp: the file is written with the 3GP muxer, as .3gpp is no muxer name', async () => {
    const source = mobile();
    const output = await rewrap(source, '3gpp');
    expectRewritten(factsOf(output, '3gp'), '3gp', ['mpeg4', 'aac']);
    expectSameLength(factsOf(source, 'mp4'), factsOf(output, '3gp'));
  }, TIMEOUT_MS);

  it('mod: a camcorder file is an MPEG program stream', async () => {
    requireEncoders('mpeg2video', 'mp2');
    const source = runFfmpeg(
      [...testPatternInput({ width: 320, height: 240, fps: 25, seconds: 2 }), ...sineInput(44100, 2), '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpeg'],
      'mod'
    );
    const output = await rewrap(source, 'mod');
    expectRewritten(factsOf(output, 'mpg'), 'mpeg', ['mpeg2video', 'mp2']);
    expectSameLength(factsOf(source, 'mpg'), factsOf(output, 'mpg'));
  }, TIMEOUT_MS);

  it('mpe: the alias spelling of mpg rewraps the MPEG program stream instead of transcoding to an incompatible codec', async () => {
    requireEncoders('mpeg2video', 'mp2');
    const source = runFfmpeg(
      [
        ...testPatternInput({ width: 320, height: 240, fps: 25, seconds: 1 }),
        ...sineInput(44100, 1),
        '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpeg',
      ],
      'mpe'
    );
    const output = await convertFile(source, 'mpe', 'mpg', {}, 'sample.mpe');
    expectRewritten(factsOf(output.buffer, 'mpg'), 'mpeg', ['mpeg2video', 'mp2']);
    expect(withMediaFile(output.buffer, 'mpg', (file) => decodeStatus(file))).toBe(0);
  }, TIMEOUT_MS);

  it('swf: keeps its FLV1 picture and MP3 sound when the demuxer marks no keyframe', async () => {
    requireEncoders('flv', 'libmp3lame');
    const source = runFfmpeg(
      [
        ...testPatternInput({ width: 160, height: 120, fps: 10, seconds: 0.6 }),
        ...sineInput(44100, 0.6),
        '-c:v', 'flv1', '-q:v', '2', '-c:a', 'libmp3lame', '-ar', '44100', '-b:a', '64k', '-f', 'swf',
      ],
      'swf'
    );
    const output = await rewrap(source, 'swf');
    expectRewritten(factsOf(output, 'swf'), 'swf', ['mp3', 'flv1']);
    const frames = videoFrameCount(source, 'swf');
    expect(frames).toBeGreaterThan(0);
    expect(videoFrameCount(output, 'swf')).toBe(frames);
    expect(withMediaFile(output, 'swf', (file) => decodeStatus(file))).toBe(0);
  }, TIMEOUT_MS);

  it('dv: a DV file keeps its DV picture and PCM sound', async () => {
    requireEncoders('dvvideo', 'pcm_s16le');
    const source = runFfmpeg(
      [
        ...testPatternInput({ width: 720, height: 576, fps: 25, seconds: 0.4 }),
        ...sineInput(48000, 0.4),
        '-ac', '2', '-c:v', 'dvvideo', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-f', 'dv',
      ],
      'dv'
    );
    const output = await rewrap(source, 'dv');
    expectRewritten(factsOf(output, 'dv'), 'dv', ['dvvideo', 'pcm_s16le']);
    expectSameLength(factsOf(source, 'dv'), factsOf(output, 'dv'));
    expect(withMediaFile(output, 'dv', (file) => decodeStatus(file))).toBe(0);
  }, TIMEOUT_MS);

  it('mxf: an MXF file keeps its MPEG-2 picture and PCM sound', async () => {
    requireEncoders('mpeg2video', 'pcm_s16le');
    const source = runFfmpeg(
      [
        ...testPatternInput({ width: 720, height: 576, fps: 25, seconds: 0.4 }),
        ...sineInput(48000, 0.4),
        '-c:v', 'mpeg2video', '-b:v', '2M', '-c:a', 'pcm_s16le', '-ar', '48000', '-f', 'mxf',
      ],
      'mxf'
    );
    const output = await rewrap(source, 'mxf');
    expectRewritten(factsOf(output, 'mxf'), 'mxf', ['mpeg2video', 'pcm_s16le']);
    expectSameLength(factsOf(source, 'mxf'), factsOf(output, 'mxf'));
    expect(withMediaFile(output, 'mxf', (file) => decodeStatus(file))).toBe(0);
  }, TIMEOUT_MS);

  it('vob: writes a VOB with the VOB muxer and keeps its MPEG-2 picture and MP2 sound', async () => {
    requireEncoders('mpeg2video', 'mp2');
    const source = runFfmpeg(
      [
        ...testPatternInput({ width: 320, height: 240, fps: 25, seconds: 0.4 }),
        ...sineInput(44100, 0.4),
        '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'vob',
      ],
      'vob'
    );
    const output = await rewrap(source, 'vob');
    expectRewritten(factsOf(output, 'vob'), 'mpeg', ['mpeg2video', 'mp2']);
    expectSameLength(factsOf(source, 'vob'), factsOf(output, 'vob'));
    expect(withMediaFile(output, 'vob', (file) => decodeStatus(file))).toBe(0);
  }, TIMEOUT_MS);

  it.for([
    ['3g2', 'ffs-650vid.3g2', '3g2', ['mpeg4', 'aac']],
    ['dvr', 'ffs-ss2.dvr', 'asf', ['mpeg2video', 'ac3']],
    ['mpeg', 'samples-eof.mpeg', 'mpeg', ['mpeg1video', 'mp2']],
    ['mpg', 'fate-pcm_aud.mpg', 'mpeg', ['pcm_dvd']],
    ['ogv', 'fate-bear.ogv', 'ogg', ['theora', 'vorbis']],
    ['amr', 'fate-12.2k.amr', 'amr', ['amr_nb']],
    ['rmvb', 'fate-spygames-2mb.rmvb', 'rm', ['rv20', 'ac3']],
    ['wtv', 'fate-law-and-order-partial.wtv', 'wtv', ['mpeg2video', 'mp2']],
  ] as const)('%s: a real sample keeps its container and the codecs the muxer carries', { timeout: TIMEOUT_MS }, async ([format, sample, container, codecs], ctx) => {
    const real = await requireRealworldSample(ctx, sample);
    const output = await rewrap(real.bytes, format);
    // QCELP (3GPP2) is written as AAC, Cook and RealVideo 4 (RealMedia) as AC-3 and RealVideo 2; every other stream is copied.
    expectRewritten(factsOf(output, format), container, codecs);
    expect(withMediaFile(output, format, (file) => decodeStatus(file))).toBe(0);
  });

  it('rm: the sound keeps its length (the transcode wrote AAC sound of no length) and the picture its frames', async (ctx) => {
    const real = await requireRealworldSample(ctx, 'fate-sipr_5k0.rm');
    const output = await rewrap(real.bytes, 'rm');
    const facts = factsOf(output, 'rm');
    expectRewritten(facts, 'rm', ['rv10', 'ac3']);
    expectSameLength(factsOf(real.bytes, 'rm'), facts);
    // Every stream of the output decodes to its full length: RealVideo 1.0 packets carry their own times (77 frames over 19 s), and AC-3 is not cut short.
    expect(withMediaFile(output, 'rm', (file) => decodeStatus(file))).toBe(0);
    expect(withMediaFile(output, 'rm', (file) => {
      const probed = probeFile(ffprobe(), file);
      return probed.streams.map((stream) => Math.round(Number((stream as { duration?: string }).duration ?? 0)));
    })).toEqual([19, 20]);
  }, TIMEOUT_MS);

  it('a request that asks for another sound is not a rewrap and keeps its earlier answer', async () => {
    const source = mobile();
    const failure = await convertFile(source, '3gpp', '3gpp', { audioVolume: 50 }, 'sample.3gpp').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConversionFailedError);
    expect((failure as Error).message).toBe('Native FFmpeg transcoding failed for 3gpp -> 3gpp: the target container has no FFmpeg muxer.');
  }, TIMEOUT_MS);
});

describe('which streams a rewrap copies', () => {
  const stream = (type: InputStream['type'], codecName: string): InputStream => ({ index: 0, type, codecName, attachedPicture: false, rotation: 0 });

  it('copies a stream the muxer carries and writes another codec for one it does not', () => {
    const container = rewrapContainerFor('3g2', '3g2', {});
    expect(container).toBeDefined();
    expect(rewrapStreamArgs(container!, [stream('video', 'mpeg4'), stream('audio', 'aac')])).toEqual(['-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy']);
    expect(rewrapStreamArgs(container!, [stream('video', 'mpeg4'), stream('audio', 'qcelp')])).toEqual(['-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k']);
  });

  it('writes RealMedia pictures and sound again with the codecs the muxer writes', () => {
    const container = rewrapContainerFor('rmvb', 'rmvb', {})!;
    expect(rewrapStreamArgs(container, [stream('video', 'rv40'), stream('audio', 'cook')])).toEqual(['-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'rv20', '-c:a', 'ac3', '-b:a', '192k']);
    // The muxer copies no RealMedia stream usably: RealVideo 1.0 and SIPR are written again too.
    expect(rewrapStreamArgs(container, [stream('video', 'rv10'), stream('audio', 'sipr')])).toEqual(['-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'rv20', '-c:a', 'ac3', '-b:a', '192k']);
    expect(rewrapStreamArgs(rewrapContainerFor('rm', 'rm', {})!, [stream('video', 'rv10'), stream('audio', 'sipr')])).toEqual(['-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'rv10', '-c:a', 'ac3', '-b:a', '192k']);
  });

  it('maps no picture for an audio-only container', () => {
    expect(rewrapStreamArgs(rewrapContainerFor('amr', 'amr', {})!, [stream('audio', 'amr_nb')])).toEqual(['-map', '0:a:0', '-c:a', 'copy']);
  });

  it('copies only the raw video elementary stream for cavs -> cavs even when the input also carries audio', () => {
    const container = rewrapContainerFor('cavs', 'cavs', {});
    expect(container).toEqual({ muxer: 'cavsvideo', videoOnly: true });
    expect(rewrapStreamArgs(container!, [stream('video', 'cavs'), stream('audio', 'mp2')])).toEqual(['-map', '0:v:0', '-c:v', 'copy']);
    expect(rewrapContainerFor('cavs', 'cavs', { trim: { start: 1 } })).toEqual({ muxer: 'cavsvideo', videoOnly: true });
    expect(rewrapContainerFor('cavs', 'cavs', { videoResolution: '720p' })).toBeUndefined();
    expect(rewrapContainerFor('mp4', 'cavs', {})).toBeUndefined();
  });

  it('copies SWF FLV1 picture and MP3 sound with the initial non-keyframes kept, and writes other streams it can carry', () => {
    const container = rewrapContainerFor('swf', 'swf', {});
    expect(container).toBeDefined();
    expect(container!.muxer).toBe('swf');
    expect(rewrapStreamArgs(container!, [stream('video', 'flv1'), stream('audio', 'mp3')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy', '-copyinkf',
    ]);
    expect(rewrapStreamArgs(container!, [stream('video', 'rawvideo'), stream('audio', 'pcm_s16le')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'flv1', '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-copyinkf',
    ]);
  });

  it('writes the DV, MXF and VOB containers with the codecs their muxers carry', () => {
    const dv = rewrapContainerFor('dv', 'dv', {})!;
    expect(dv.muxer).toBe('dv');
    expect(rewrapStreamArgs(dv, [stream('video', 'dvvideo'), stream('audio', 'pcm_s16le')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy',
    ]);
    expect(rewrapStreamArgs(dv, [stream('video', 'dvvideo'), stream('audio', 'aac')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'pcm_s16le',
    ]);
    const mxf = rewrapContainerFor('mxf', 'mxf', {})!;
    expect(mxf).toEqual({ muxer: 'mxf' });
    expect(rewrapStreamArgs(mxf, [stream('video', 'mpeg2video'), stream('audio', 'pcm_s16le')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy',
    ]);
    const vob = rewrapContainerFor('vob', 'vob', {})!;
    expect(vob.muxer).toBe('vob');
    expect(rewrapStreamArgs(vob, [stream('video', 'mpeg2video'), stream('audio', 'mp2')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy',
    ]);
    expect(rewrapStreamArgs(vob, [stream('video', 'mpeg2video'), stream('audio', 'aac')])).toEqual([
      '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'mp2', '-b:a', '192k',
    ]);
  });

  it('applies only to the same format and to a request that keeps the streams', () => {
    expect(rewrapContainerFor('mp4', '3gpp', {})).toBeUndefined();
    expect(rewrapContainerFor('3gpp', '3gpp', { audioBitrate: '64k' })).toBeUndefined();
    expect(rewrapContainerFor('3gpp', '3gpp', { trim: { start: 1 } })).toBeDefined();
    expect(rewrapContainerFor('mp4', 'mp4', {})).toBeUndefined();
  });

  it('treats alias spellings of one container as the same format', () => {
    expect(rewrapContainerFor('mpe', 'mpg', {})).toEqual({ muxer: 'mpeg', carriedAudio: new Set(['mp1', 'mp2', 'mp3', 'pcm_dvd', 'pcm_s16be', 'ac3', 'dts']), audioFallback: ['-c:a', 'mp2', '-b:a', '192k'] });
    expect(rewrapContainerFor('mpeg', 'mpg', {})).toBeDefined();
    expect(rewrapContainerFor('mpg', 'mpeg', {})).toBeDefined();
  });
});

describe('the DSS pair is withdrawn', () => {
  it('lists no target for a DSS recording that FFmpeg has no muxer to write', () => {
    expect(FORMAT_REGISTRY.dss.targetFormats).toEqual(['aac', 'aiff', 'flac', 'm4a', 'mp3', 'wav', 'wma']);
  });
});
