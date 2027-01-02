import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversionFailedError,
  ConversionOptions,
  EngineUnavailableError,
  InvalidMediaOptionError,
  AudioCodec,
  VideoRateControl,
} from '../types';
import { probeHardwareAcceleration, probeSupportedEncoders, type HardwareAccelerationCapabilities } from './media-hw-probe';
import { resolveVideoCodec, type VideoCodecName } from './media-video-codec';
import {
  PASS_LOG_PREFIX_PATTERN,
  STILL_IMAGE_TARGETS,
  addTrimInputArgs,
  aspectReshapeFilter,
  assertTwoPassSupported,
  formatTrimBoundary,
  isTwoPassRequested,
  requiresOutputSeek,
  resolveAspectRatio,
  resolveFastStart,
  resolveOutputDuration,
  stillImageArguments,
  twoPassEncoderArgs,
  type AspectPlan,
  type TwoPassStage,
} from './media-ffmpeg-container-args';
import { assertChannelLimits, opusDefaultBitrate, planAudioChannels } from './media-audio-channels';
import {
  AUDIO_TARGET_SPECS,
  assertEncoderAvailable,
  AudioTargetSpec,
  isAudioOnlyTarget,
  NoAudioStreamError,
  resampleRateFor,
  resolveAudioTargetSpec,
  VORBIS_DEFAULT_QUALITY,
} from './media-audio-targets';
import {
  FfprobePath,
  type StreamLayout,
  firstVideoStream,
  layoutColorTransfer,
  probeStreamLayout,
  probeAudioChannels,
  probeAudioSampleRate,
  probeAudioStreamCount,
  probeVideoColorTransfer,
  resolveFfprobeBinary,
} from './media-ffprobe';
import { DEFAULT_TONE_MAP, TONE_MAP_MODES } from './hdr-tonemap';
import { escapeFfmpegFilterPath } from './media-filter-escape';
import { pictureOf, softwareEncoderThreads } from './media-encoder-threads';
import { type Vp9Deadline, vp9DeadlineOfInput, vp9SpeedArgs } from './media-vp9-effort';
import type { LayoutStream } from './mp4-layout';
import {
  assertAudioCodecsFitCopyContainer,
  assertCopyOptionsCompatible,
  needsAacAdtsToAsc,
  rewrapArguments,
} from './media-ffmpeg-rewrap';
import { addWavPacketSize, readWavInputFacts } from './media-wav-input';
import { type MediaInput, mediaInputArgs, openMediaInput } from './media-process';
import { SDR_COLOUR_ARGS, type VideoToneMapPlan, assertZscaleAvailable, planVideoToneMap, probeVideoMaxLightLevel } from './media-hdr';
import {
  chooseResampler,
  LoudnessMeasurement,
  loudnormApplyFilter,
  loudnormMeasureFilter,
  resampleFilter,
  resamplePrecisionFor,
  resolveDither,
  resolveLoudnessTarget,
} from './media-audio-quality';
import {
  BITMAP_SUBTITLE_CODECS,
  CHAPTER_CONTAINERS,
  planStreamMapping,
  StreamMapPlan,
  VARIABLE_FRAME_RATE_CONTAINERS,
  VideoContainer,
} from './media-stream-plan';

import {
  addVideoArguments,
  buildAnimatedImageVideoFilters,
  BURN_GRAPH_OUTPUT,
  hasRequestedFrameRate,
  type VideoStageInput,
} from './media-ffmpeg-video-args';
export {
  H264_ALLOWED_PROFILES,
  H264_ALLOWED_LEVELS,
  HEVC_ALLOWED_PROFILES,
  AV1_ALLOWED_PROFILES,
  X26X_PRESETS,
  X26X_DEFAULT_PRESET,
  SVT_AV1_DEFAULT_PRESET,
  SVT_AV1_PRESET_RANGE,
} from './media-ffmpeg-video-args';
export {
  probeAudioChannels,
  probeAudioSampleRate,
  probeAudioStreamCount,
  probeVideoColorTransfer,
  resolveFfprobeBinary,
};
export type { FfprobePath };
export { isTwoPassRequested, resolveEffectiveMediaTarget, type TwoPassStage } from './media-ffmpeg-container-args';
export {
  hasCachedHardwareProbe,
  probeHardwareAcceleration,
  probeSupportedEncoders,
  resetHardwareAccelerationCache,
  usesHardwareVideoEncoder,
} from './media-hw-probe';
export type { HardwareAccelerationCapabilities, HardwareProbeEnvironment } from './media-hw-probe';
export {
  DEFAULT_PACKAGING_LADDER,
  MAX_LADDER_RUNGS,
  PACKAGING_AUDIO_ENCODERS,
  PACKAGING_VIDEO_ENCODERS,
  buildHlsDashArguments,
  probePackagingSource,
} from './media-ffmpeg-packaging-args';
export type { PackagingSource } from './media-ffmpeg-packaging-args';

export const AUDIO_CODEC_MAP: Record<AudioCodec, string> = {
  aac: 'aac',
  mp3: 'libmp3lame',
  opus: 'libopus',
  flac: 'flac',
  vorbis: 'libvorbis',
  pcm_s16le: 'pcm_s16le',
  copy: 'copy',
};

/** Decimals of the input start offset passed to ffmpeg: microseconds, the precision of its timeline. */
const CHAPTER_OFFSET_DECIMALS = 6;

/** Codec of an external soft subtitle track when no input stream decided it: text containers convert, others copy. */
const SOFT_SUBTITLE_CODEC_BY_CONTAINER: Readonly<Record<string, string>> = {
  mp4: 'mov_text',
  mov: 'mov_text',
  webm: 'webvtt',
};
/** Forces 16-bit samples, so the dithered reduction happens in the resampler that carries the dither setting. */
const SIXTEEN_BIT_FORMAT_FILTER = 'aformat=sample_fmts=s16';
/** Re-encoded audio starts at zero, with the first-sample drift corrected, so audio and video stay in step. */
const AUDIO_SYNC_FILTER = 'aresample=async=1:first_pts=0';

function assertSampleRateLimits(tgt: string, spec: AudioTargetSpec, sampleRate: number | undefined): void {
  if (sampleRate === undefined) return;
  if (spec.fixedSampleRate !== undefined && sampleRate !== spec.fixedSampleRate) {
    throw new InvalidMediaOptionError(
      `The '${tgt}' target only supports a ${spec.fixedSampleRate} Hz sample rate, but ${sampleRate} Hz was requested.`
    );
  }
  if (spec.allowedSampleRates && !spec.allowedSampleRates.includes(sampleRate)) {
    throw new InvalidMediaOptionError(
      `The '${tgt}' target supports the sample rates ${spec.allowedSampleRates.join(', ')} Hz, but ${sampleRate} Hz was requested.`
    );
  }
  if (spec.maxSampleRate !== undefined && sampleRate > spec.maxSampleRate) {
    throw new InvalidMediaOptionError(
      `The '${tgt}' target supports sample rates up to ${spec.maxSampleRate} Hz, but ${sampleRate} Hz was requested.`
    );
  }
}

/**
 * Rejects a sample rate or channel count that the target's encoder cannot honour, before ffmpeg
 * runs. The limits describe the target's own encoder, so they apply unless the caller swaps the codec.
 */
async function assertEncoderLimits(
  tgt: string,
  spec: AudioTargetSpec,
  options: ConversionOptions,
  input: MediaInput,
  ffmpegBin?: string | null
): Promise<void> {
  assertSampleRateLimits(tgt, spec, options.audio?.sampleRate ?? options.audioSampleRate);
  await assertChannelLimits(tgt, spec, options, input, ffmpegBin);
}

/**
 * Output arguments that keep exactly one audio stream: every other stream class is dropped and the
 * selected audio stream (the first by default) is mapped explicitly. An input without that stream
 * throws instead of producing an empty or video-carrying file.
 */
async function audioOnlyStreamArgs(
  tgt: string,
  input: MediaInput,
  options: ConversionOptions,
  ffmpegBin?: string | null
): Promise<string[]> {
  const track = options.audio?.track;
  if (track === 'all') {
    throw new InvalidMediaOptionError(`The '${tgt}' target holds a single audio stream; audio.track 'all' is not supported.`);
  }
  const index = track ?? 0;
  if (!Number.isInteger(index) || index < 0) {
    throw new InvalidMediaOptionError('Audio track index must be a non-negative integer.');
  }
  if (fs.existsSync(input.path)) {
    const available = await probeAudioStreamCount(input, resolveFfprobeBinary(ffmpegBin), options.signal);
    if (available === 0) {
      throw new NoAudioStreamError(`The input has no audio stream, so it cannot be converted to '${tgt}'.`);
    }
    if (index >= available) {
      throw new InvalidMediaOptionError(
        `Audio track ${index} does not exist; the input has ${available} audio stream(s).`
      );
    }
  }
  return ['-vn', '-sn', '-dn', '-map', `0:a:${index}`];
}

/**
 * Stage of the two-pass loudness normalisation: `measure` builds the arguments of the analysing pass (no
 * output file), `apply` builds the encode with the measured values.
 */
export type LoudnessStage = { kind: 'measure' } | { kind: 'apply'; measurement: LoudnessMeasurement };

export interface FfmpegBuildStage {
  overrideTimestamp?: string;
  loudnessStage?: LoudnessStage;
  passStage?: TwoPassStage;
}

export interface TwoPassBuildOptions {
  logPrefix: string;
  loudnessStage?: LoudnessStage;
}

/** Arguments of the loudness measuring pass: the audio of the conversion through loudnorm, to a null sink. */
export async function buildLoudnessMeasureArguments(
  input: MediaInput,
  tgt: string,
  options: ConversionOptions,
  ffmpegBin?: string | null
): Promise<string[]> {
  return buildFfmpegArguments(input, '', tgt, options, ffmpegBin, { loudnessStage: { kind: 'measure' } });
}

/**
 * Arguments of a two-pass VBR encode: the analysing pass (video only, to a null sink) and the encode that
 * reads its statistics. Both read and write the pass log `logPrefix` in the process's working directory, so
 * the caller runs them in a job directory it removes afterwards. A request that is not two-pass is rejected.
 */
export async function buildTwoPassArguments(
  input: MediaInput,
  outputPath: string,
  tgt: string,
  options: ConversionOptions,
  ffmpegBin: string | null | undefined,
  stage: TwoPassBuildOptions
): Promise<[string[], string[]]> {
  if (!isTwoPassRequested(options)) {
    throw new InvalidMediaOptionError('Two-pass arguments were requested without rateControl.twoPass.');
  }
  const { logPrefix, loudnessStage } = stage;
  const build = (pass: 1 | 2) =>
    buildFfmpegArguments(input, outputPath, tgt, options, ffmpegBin, { loudnessStage, passStage: { pass, logPrefix } });
  return [await build(1), await build(2)];
}

/** The request one argument build serves and the three lists it fills in order: global options, inputs and outputs. */
export interface BuildContext {
  input: MediaInput;
  tgt: string;
  options: ConversionOptions;
  ffmpegBin?: string | null;
  loudnessStage?: LoudnessStage;
  passStage?: TwoPassStage;
  globalArgs: string[];
  inputArgs: string[];
  outputArgs: string[];
}

/** What the stream mapping decided, for the video and audio stages that follow. */
export interface StreamMapping {
  inputLayout: StreamLayout | undefined;
  burnRequested: boolean;
  burnBitmapStream: LayoutStream | undefined;
  streamPlan: StreamMapPlan | undefined;
  audioOnlyMapArgs: string[];
}

const ANIMATED_IMAGE_TARGETS: ReadonlySet<string> = new Set(['webp', 'gif']);
const GIF_PALETTE_FILTER =
  'split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3';

const VIDEO_TARGETS: ReadonlySet<string> = new Set([
  'mp4', 'mkv', 'avi', 'mov', 'webm',
  'flv', 'wmv', '3gp', '3gpp', '3g2', 'm4v',
  'ts', 'm2ts', 'mts', 'ogv', 'mpg', 'mpeg', 'mpe', 'm2v', 'vob', 'mod',
  'asf', 'f4v', 'mxf', 'rm', 'rmvb', 'nut', 'wtv', 'dvr', 'dv', 'swf', 'cavs',
  'qt', 'divx', 'xvid',
]);
const VIDEO_ONLY_ELEMENTARY_TARGETS: ReadonlySet<string> = new Set(['m2v', 'cavs']);
const SOFT_SUBTITLE_TARGETS: ReadonlySet<string> = new Set(['mp4', 'mov', 'mkv', 'webm']);
const MIN_AUDIO_SAMPLE_RATE = 8000;
const MAX_AUDIO_SAMPLE_RATE = 192000;
const MAX_AUDIO_VOLUME_PERCENT = 200;

/**
 * Builds optimized, compliant FFmpeg argument array with hardware acceleration,
 * strict filter graph ordering, rate control, and profile/level validation.
 *
 * An `audio.loudness` request needs a `loudnessStage`: the measuring pass (see buildLoudnessMeasureArguments)
 * and then this call with the measurement, so a normalisation is never applied from invented numbers.
 */
export async function buildFfmpegArguments(
  input: MediaInput,
  outputPath: string,
  tgt: string,
  options: ConversionOptions = {},
  ffmpegBin?: string | null,
  stage?: FfmpegBuildStage
): Promise<string[]> {
  const { overrideTimestamp, loudnessStage, passStage } = stage ?? {};
  const ctx: BuildContext = { input, tgt, options, ffmpegBin, loudnessStage, passStage, globalArgs: ['-y'], inputArgs: [], outputArgs: [] };
  if (options.thumbnail) return thumbnailArguments(ctx, outputPath, overrideTimestamp);
  if (options.subtitles?.mode === 'extract') return subtitleExtractionArguments(ctx, outputPath);
  if (STILL_IMAGE_TARGETS.has(tgt)) return stillImageArguments(ctx, outputPath);
  if (ANIMATED_IMAGE_TARGETS.has(tgt)) return animatedImageArguments(ctx, outputPath);
  return (await rewrapArguments(ctx, outputPath, addTrimInputArgs)) ?? (await transcodeArguments(ctx, outputPath));
}

/** Animated WebP or palette-quantised GIF from a video/animation input; never injects audio streams or audio codecs. */
async function animatedImageArguments(ctx: BuildContext, outputPath: string): Promise<string[]> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) {
    outputArgs.push('-t', String(outputDuration));
  }
  const aspect = resolveAspectRatio(options.aspectRatio);
  const filters = buildAnimatedImageVideoFilters(options, aspect);
  outputArgs.push('-an', '-sn', '-dn');
  if (tgt === 'webp') {
    if (filters.length > 0) {
      outputArgs.push('-vf', filters.join(','));
    }
    outputArgs.push('-c:v', 'libwebp_anim', '-compression_level', '2', '-quality', '75', '-loop', '0');
  } else {
    const gifFilter = filters.length > 0 ? `${filters.join(',')},${GIF_PALETTE_FILTER}` : GIF_PALETTE_FILTER;
    outputArgs.push('-vf', gifFilter, '-loop', '0');
  }
  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

/** A single frame image. */
function thumbnailArguments(ctx: BuildContext, outputPath: string, overrideTimestamp: string | undefined): string[] {
  const { input, tgt, options, globalArgs, inputArgs, outputArgs } = ctx;
  const timestamp = overrideTimestamp || options.thumbnail?.at?.[0] || '00:00:01.000';
  if (options.thumbnail?.accurate || requiresOutputSeek(input)) {
    inputArgs.push(...mediaInputArgs(input));
    outputArgs.push('-ss', timestamp);
  } else {
    inputArgs.push('-ss', timestamp, ...mediaInputArgs(input));
  }

  const videoFilters: string[] = [];
  if (options.thumbnail?.width && options.thumbnail.width > 0) {
    videoFilters.push(`scale=${options.thumbnail.width}:-2`);
  }
  videoFilters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  outputArgs.push('-vf', videoFilters.join(','));

  outputArgs.push('-frames:v', '1', '-update', '1', '-an');
  const imgCodec = (tgt === 'png' || options.thumbnail?.format === 'png') ? 'png' : 'mjpeg';
  outputArgs.push('-c:v', imgCodec);

  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

function subtitleFormatOf(tgt: string): string {
  if (tgt === 'vtt') return 'vtt';
  return tgt === 'ass' ? 'ass' : 'srt';
}

function subtitleCodecOf(format: string): string {
  if (format === 'vtt') return 'webvtt';
  return format === 'ass' ? 'ass' : 'srt';
}

/** The subtitle stream demuxed on its own. */
function subtitleExtractionArguments(ctx: BuildContext, outputPath: string): string[] {
  const { input, tgt, options, globalArgs, inputArgs, outputArgs } = ctx;
  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));

  outputArgs.push('-vn', '-an');
  const sIdx = typeof options.subtitles?.streamIndex === 'number' ? options.subtitles.streamIndex : 0;
  if (sIdx < 0) {
    throw new InvalidMediaOptionError('Subtitle stream index must be non-negative.');
  }
  outputArgs.push('-map', `0:s:${sIdx}`);

  const subFmt = options.subtitles?.format || subtitleFormatOf(tgt);
  outputArgs.push('-c:s', subtitleCodecOf(subFmt));

  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

/** The standard video or audio transcode. */
async function transcodeArguments(ctx: BuildContext, outputPath: string): Promise<string[]> {
  const { input, tgt, options, ffmpegBin, passStage, globalArgs, inputArgs, outputArgs } = ctx;
  const wav = addTranscodeInputArgs(ctx);

  const isVideo = VIDEO_TARGETS.has(tgt);
  const audioSpec = isAudioOnlyTarget(tgt) ? resolveAudioTargetSpec(tgt) : undefined;

  const twoPass = isTwoPassRequested(options);
  assertTwoPassRequest(ctx, isVideo, twoPass);
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) {
    outputArgs.push('-t', String(outputDuration));
  }
  const fastStart = resolveFastStart(options, tgt, tgt === 'mp4' || tgt === 'mov' || audioSpec?.muxer === 'ipod');
  const aspect = resolveAspectRatio(options.aspectRatio);
  assertRequestsFitTarget(ctx, isVideo, audioSpec, aspect);

  // The spec's limits describe its own encoder; a caller-selected different codec has other limits.
  const specEncoderInUse =
    audioSpec !== undefined && (!options.audio?.codec || AUDIO_CODEC_MAP[options.audio.codec] === audioSpec.encoder);
  const audioLimitSpec = resolveAudioLimitSpec(tgt, isVideo, audioSpec, specEncoderInUse, options);
  if (audioLimitSpec) {
    await assertEncoderLimits(tgt, audioLimitSpec, options, input, ffmpegBin);
  }

  const mapping = await addStreamMapping(ctx, isVideo, audioSpec);
  addSoftSubtitleCodecArgs(ctx, mapping.streamPlan);

  if (isVideo) {
    await addVideoArguments(ctx, { aspect, fastStart, twoPass, mapping });
  }

  // The analysing pass writes its statistics and no media: no audio, no subtitles, a null sink.
  if (passStage?.pass === 1) {
    addVariableFrameRateTiming(ctx, isVideo);
    return [...globalArgs, ...inputArgs, ...outputArgs, '-an', '-sn', '-dn', '-f', 'null', os.devNull];
  }

  // Timing: keep the source's own frame timestamps (variable frame rate) unless a rate was requested,
  // in which case the fps filter has already produced a constant rate.
  addVariableFrameRateTiming(ctx, isVideo);

  if (VIDEO_ONLY_ELEMENTARY_TARGETS.has(tgt)) {
    outputArgs.push('-an', '-sn', '-dn');
    return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
  }

  const measureArguments = await addAudioArguments(ctx, { isVideo, audioSpec, audioLimitSpec, specEncoderInUse, mapping });
  if (measureArguments) return measureArguments;

  if (audioSpec?.muxer === 'ipod' && fastStart) {
    outputArgs.push('-movflags', '+faststart');
  }

  addWavPacketSize(inputArgs, wav, options, outputArgs, ffmpegBin);
  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

/** Trim, the input itself and the external subtitle file of a soft subtitle request; returns the WAV facts of the input. */
function addTranscodeInputArgs(ctx: BuildContext): ReturnType<typeof readWavInputFacts> {
  const { input, tgt, options, inputArgs } = ctx;
  addTrimInputArgs(ctx);
  const wav = readWavInputFacts(tgt, input.path, inputArgs);
  inputArgs.push(...mediaInputArgs(input));

  if (options.subtitles?.mode === 'soft') {
    if (!options.subtitles.input) {
      throw new InvalidMediaOptionError("Subtitle 'soft' mode adds an external subtitle file, which a request cannot supply; burn a subtitle stream of the input with 'burn' and streamIndex instead.");
    }
    const subtitleFile = options.subtitles.input;
    inputArgs.push(...mediaInputArgs(openMediaInput(subtitleFile, path.extname(subtitleFile).slice(1))));
  }
  return wav;
}

function assertTwoPassRequest(ctx: BuildContext, isVideo: boolean, twoPass: boolean): void {
  const { tgt, passStage } = ctx;
  if (twoPass && !isVideo) {
    throw new InvalidMediaOptionError(`twoPass applies to video targets; '${tgt}' is not one.`);
  }
  if (twoPass && !passStage) {
    throw new ConversionFailedError('A twoPass request needs both passes; build the arguments with buildTwoPassArguments.');
  }
  if (passStage && !PASS_LOG_PREFIX_PATTERN.test(passStage.logPrefix)) {
    throw new ConversionFailedError(`Invalid pass log prefix "${passStage.logPrefix}".`);
  }
}

/** Refuses the aspect ratio, subtitle and audio codec requests the target container cannot carry. */
function assertRequestsFitTarget(ctx: BuildContext, isVideo: boolean, audioSpec: AudioTargetSpec | undefined, aspect: AspectPlan | undefined): void {
  const { tgt, options } = ctx;
  if (aspect && !isVideo) {
    throw new InvalidMediaOptionError(`aspectRatio applies to video targets; '${tgt}' is not one.`);
  }

  if (options.subtitles?.mode === 'burn' && !isVideo) {
    throw new InvalidMediaOptionError("Subtitle 'burn' mode is only supported for video targets.");
  }
  if (options.subtitles?.mode === 'soft' && !SOFT_SUBTITLE_TARGETS.has(tgt)) {
    throw new InvalidMediaOptionError(`Container '${tgt}' does not support soft subtitle embedding.`);
  }

  // Audio codec validation and container compatibility gates
  if (options.audio?.codec) {
    if (options.audio.codec === 'copy') {
      assertCopyOptionsCompatible(tgt, options);
    } else {
      assertAudioCodecFitsTarget(tgt, options.audio.codec, audioSpec);
    }
  }
}

function assertAudioCodecFitsTarget(tgt: string, ac: AudioCodec, audioSpec: AudioTargetSpec | undefined): void {
  if (!AUDIO_CODEC_MAP[ac]) {
    throw new InvalidMediaOptionError(`Unsupported audio codec '${ac}'.`);
  }
  if (tgt === 'webm' && ac !== 'opus' && ac !== 'vorbis') {
    throw new InvalidMediaOptionError(
      `WebM container only supports 'opus' or 'vorbis' audio codecs, but '${ac}' was requested.`
    );
  }
  if (tgt === 'ogg' && ac !== 'opus' && ac !== 'vorbis' && ac !== 'flac') {
    throw new InvalidMediaOptionError(
      `Ogg container only supports 'opus', 'vorbis', or 'flac' audio codecs, but '${ac}' was requested.`
    );
  }
  if ((tgt === 'mp4' || tgt === 'mov') && ac === 'vorbis') {
    throw new InvalidMediaOptionError("MP4/MOV container does not support 'vorbis' audio codec.");
  }
  if (audioSpec && !audioSpec.userCodecs.includes(ac)) {
    throw new InvalidMediaOptionError(`The '${tgt}' target does not support the '${ac}' audio codec.`);
  }
}

// Stream mapping
// The input is probed so every audio track, every subtitle the container can carry and (for mkv) the
// attachments are mapped explicitly, instead of ffmpeg's one-audio, one-subtitle default selection.
// A missing input file (argument-only callers) keeps the earlier selection rules.
async function addStreamMapping(ctx: BuildContext, isVideo: boolean, audioSpec: AudioTargetSpec | undefined): Promise<StreamMapping> {
  const { input, tgt, options, ffmpegBin, outputArgs } = ctx;
  const inputLayout =
    !audioSpec && isVideo && fs.existsSync(input.path)
      ? await probeStreamLayout(input, resolveFfprobeBinary(ffmpegBin), options.signal)
      : undefined;
  const inputStreams = inputLayout?.streams;
  const burnRequested = options.subtitles?.mode === 'burn';
  const burnSubtitleStream = selectBurnSubtitleStream(options, inputStreams);
  const burnBitmapStream =
    burnSubtitleStream && BITMAP_SUBTITLE_CODECS.has(burnSubtitleStream.codecName) ? burnSubtitleStream : undefined;
  let streamPlan: StreamMapPlan | undefined;
  let audioOnlyMapArgs: string[] = [];
  if (audioSpec) {
    audioOnlyMapArgs = await audioOnlyStreamArgs(tgt, input, options, ffmpegBin);
    outputArgs.push(...audioOnlyMapArgs);
  } else if (inputStreams) {
    streamPlan = addPlannedStreamMaps(ctx, { inputLayout, inputStreams, burnRequested, burnBitmapStream });
  } else if (options.subtitles?.mode === 'soft') {
    outputArgs.push('-map', '0:v');
    if (!addAudioTrackMap(outputArgs, options.audio?.track)) {
      outputArgs.push('-map', '0:a?');
    }
    outputArgs.push('-map', '1:0');
  } else if (options.audio?.track !== undefined) {
    if (isVideo) {
      outputArgs.push('-map', '0:v:0');
    }
    addAudioTrackMap(outputArgs, options.audio.track);
  }
  return { inputLayout, burnRequested, burnBitmapStream, streamPlan, audioOnlyMapArgs };
}

/** The subtitle stream a burn request draws from the input itself; undefined when the request names an external file or none. */
function selectBurnSubtitleStream(options: ConversionOptions, inputStreams: readonly LayoutStream[] | undefined): LayoutStream | undefined {
  const embeddedBurn = options.subtitles?.mode === 'burn' && !options.subtitles.input;
  if (embeddedBurn && !inputStreams) {
    throw new InvalidMediaOptionError("Subtitle 'burn' mode needs a video input with a subtitle stream.");
  }
  if (!embeddedBurn || !inputStreams) return undefined;
  const subtitleStreams = inputStreams.filter((stream) => stream.type === 'subtitle');
  const wanted = options.subtitles?.streamIndex ?? 0;
  if (!Number.isInteger(wanted) || wanted < 0 || wanted >= subtitleStreams.length) {
    throw new InvalidMediaOptionError(
      `Subtitle 'burn' mode needs an input with subtitle stream ${wanted}; the input has ${subtitleStreams.length}.`
    );
  }
  return subtitleStreams[wanted];
}

/** Maps the audio tracks a request chose; false when it named none. */
function addAudioTrackMap(outputArgs: string[], track: number | 'all' | undefined): boolean {
  if (track === 'all') {
    outputArgs.push('-map', '0:a');
    return true;
  }
  if (typeof track === 'number') {
    if (track < 0) {
      throw new InvalidMediaOptionError('Audio track index must be non-negative.');
    }
    outputArgs.push('-map', `0:a:${track}`);
    return true;
  }
  return false;
}

/** `-map` operands, soft subtitle input, chapters and handler names of a probed input. */
function addPlannedStreamMaps(
  ctx: BuildContext,
  probed: { inputLayout: StreamLayout | undefined; inputStreams: LayoutStream[]; burnRequested: boolean; burnBitmapStream: LayoutStream | undefined }
): StreamMapPlan {
  const { tgt, options, passStage, outputArgs } = ctx;
  const { inputLayout, burnBitmapStream } = probed;
  const chapters = inputLayout?.chapters;
  const streamPlan = planStreamMapping({
    streams: probed.inputStreams,
    container: tgt as VideoContainer,
    audioTrack: options.audio?.track,
    burnSubtitles: probed.burnRequested,
    hasChapters: chapters !== undefined,
  });
  // The analysing pass of a two-pass encode reads the picture only.
  const analysisOnly = passStage?.pass === 1;
  for (const operand of streamPlan.maps) {
    // A bitmap subtitle is overlaid by a filter graph, whose output replaces the stored video stream.
    const isVideoOperand = streamPlan.videoIndex !== undefined && operand === `0:${streamPlan.videoIndex}`;
    if (analysisOnly && !isVideoOperand) continue;
    outputArgs.push('-map', burnBitmapStream && isVideoOperand ? BURN_GRAPH_OUTPUT : operand);
  }
  if (options.subtitles?.mode === 'soft' && !analysisOnly) {
    outputArgs.push('-map', '1:0');
  }
  if (CHAPTER_CONTAINERS.has(tgt) && !analysisOnly) {
    addChapterArgs(ctx, chapters);
  }
  for (const { outputIndex, name } of analysisOnly ? [] : streamPlan.handlerNames) {
    outputArgs.push(`-metadata:s:${outputIndex}`, `handler_name=${name}`);
  }
  return streamPlan;
}

function addChapterArgs(ctx: BuildContext, chapters: StreamLayout['chapters']): void {
  const { input, options, inputArgs, outputArgs } = ctx;
  let chapterInput = 0;
  if (chapters !== undefined && chapters.startTimeSec < 0) {
    // A track that starts before zero (AAC encoder delay) makes ffmpeg move the chapters later by that
    // amount, while the picture keeps its place. The chapters are read through a second open of the input
    // that is offset back by the start, which leaves each chapter on the frame it marked.
    chapterInput = inputArgs.filter((arg) => arg === '-i').length;
    inputArgs.push('-itsoffset', chapters.startTimeSec.toFixed(CHAPTER_OFFSET_DECIMALS));
    const chapterTrimStart = formatTrimBoundary(options.trim?.start, 'start');
    if (chapterTrimStart !== undefined) inputArgs.push('-ss', chapterTrimStart);
    inputArgs.push(...mediaInputArgs(input));
  }
  outputArgs.push('-map_metadata', '0', '-map_chapters', String(chapterInput));
}

/** The subtitle codecs of the output; the analysing pass of a two-pass encode writes none. */
function addSoftSubtitleCodecArgs(ctx: BuildContext, streamPlan: StreamMapPlan | undefined): void {
  const { tgt, options, passStage, outputArgs } = ctx;
  if (streamPlan?.subtitleCodec && passStage?.pass !== 1) {
    outputArgs.push('-c:s', streamPlan.subtitleCodec);
  }
  if (options.subtitles?.mode === 'soft' && passStage?.pass !== 1) {
    // For mp4, mov and webm the plan above already set the one codec every subtitle track is written with.
    const codecSetByPlan = Boolean(streamPlan?.subtitleCodec) && tgt !== 'mkv';
    if (tgt === 'mkv') {
      // Only the external track is converted; embedded tracks stay as they are (`-c:s copy` above).
      const externalTrack = streamPlan ? `:${streamPlan.subtitleCount}` : '';
      outputArgs.push(`-c:s${externalTrack}`, options.subtitles.format === 'ass' ? 'ass' : 'srt');
    } else if (!codecSetByPlan) {
      outputArgs.push('-c:s', SOFT_SUBTITLE_CODEC_BY_CONTAINER[tgt] ?? 'copy');
    }
  }
}

function addVariableFrameRateTiming(ctx: BuildContext, isVideo: boolean): void {
  if (isVideo && !hasRequestedFrameRate(ctx.options) && VARIABLE_FRAME_RATE_CONTAINERS.has(ctx.tgt)) {
    ctx.outputArgs.push('-fps_mode', 'passthrough');
  }
}

// ---- Audio ----

/** What the audio stage needs from the checks and decisions made before it. */
interface AudioStageInput {
  isVideo: boolean;
  audioSpec: AudioTargetSpec | undefined;
  audioLimitSpec: AudioTargetSpec | undefined;
  specEncoderInUse: boolean;
  mapping: StreamMapping;
}

/** Audio encoder channel and sample-rate limits shared by video targets whose default codec rejects wider inputs (`libavcodec/wmaenc.c`). */
const VIDEO_AUDIO_ENCODER_LIMITS: Readonly<Record<string, AudioTargetSpec>> = {
  wmav2: AUDIO_TARGET_SPECS.wma,
};

function resolveAudioLimitSpec(
  tgt: string,
  isVideo: boolean,
  audioSpec: AudioTargetSpec | undefined,
  specEncoderInUse: boolean,
  options: ConversionOptions
): AudioTargetSpec | undefined {
  if (audioSpec && specEncoderInUse) return audioSpec;
  if (!isVideo || options.audio?.codec) return undefined;
  const defaultEncoder = VIDEO_TARGET_DEFAULT_AUDIO[tgt];
  return defaultEncoder !== undefined ? VIDEO_AUDIO_ENCODER_LIMITS[defaultEncoder] : undefined;
}

const VIDEO_TARGET_DEFAULT_AUDIO: Readonly<Record<string, string>> = {
  webm: 'libopus',
  avi: 'libmp3lame',
  divx: 'libmp3lame',
  xvid: 'libmp3lame',
  swf: 'libmp3lame',
  wmv: 'wmav2',
  asf: 'wmav2',
  dvr: 'wmav2',
  ogv: 'libvorbis',
  mpg: 'mp2',
  mpeg: 'mp2',
  mpe: 'mp2',
  vob: 'mp2',
  mod: 'mp2',
  wtv: 'mp2',
  rm: 'ac3',
  rmvb: 'ac3',
  mxf: 'pcm_s16le',
  dv: 'pcm_s16le',
};

function resolveAudioEncoder(ctx: BuildContext, stage: AudioStageInput): string {
  const { tgt, options } = ctx;
  if (options.audio?.codec) {
    return AUDIO_CODEC_MAP[options.audio.codec];
  }
  if (stage.isVideo) {
    return VIDEO_TARGET_DEFAULT_AUDIO[tgt] ?? 'aac';
  }
  return stage.audioSpec ? stage.audioSpec.encoder : 'aac';
}

/**
 * The audio encoder, bitrate, format, filters and loudness handling. Returns the complete arguments of the
 * loudness measuring pass when that is what was asked for; undefined when the encode arguments were filled in.
 */
async function addAudioArguments(ctx: BuildContext, stage: AudioStageInput): Promise<string[] | undefined> {
  const { tgt, options, ffmpegBin, outputArgs } = ctx;
  const { isVideo, audioSpec } = stage;
  const resolvedAudioCodec = resolveAudioEncoder(ctx, stage);

  if (resolvedAudioCodec === 'copy') {
    if (fs.existsSync(ctx.input.path)) {
      const mappedAudio = (stage.mapping.inputLayout?.streams ?? []).filter((s) => s.type === 'audio');
      assertAudioCodecsFitCopyContainer(tgt, mappedAudio);
      outputArgs.push('-c:a', 'copy');
      if (needsAacAdtsToAsc(ctx.input.format, tgt, mappedAudio)) {
        outputArgs.push('-bsf:a', 'aac_adtstoasc');
      }
    } else {
      outputArgs.push('-c:a', 'copy');
    }
    if (audioSpec) outputArgs.push('-f', audioSpec.muxer);
    return undefined;
  }

  if (audioSpec && ffmpegBin) {
    assertEncoderAvailable(tgt, resolvedAudioCodec, probeSupportedEncoders(ffmpegBin));
  }

  outputArgs.push('-c:a', resolvedAudioCodec);
  if (audioSpec) {
    outputArgs.push('-f', audioSpec.muxer);
  }
  await addAudioBitrateArgs(ctx, stage, resolvedAudioCodec);

  // Audio filters and ITU-R BS.775 downmix
  const audioFilters: string[] = [];
  /** `-ac` and `-ar`: shared by the encode and the loudness measuring pass, which must see the same audio. */
  const audioFormatArgs: string[] = [];
  if (isVideo) {
    // The audio is re-encoded: start it at zero and fill or trim leading gaps so it stays in step with the picture.
    audioFilters.push(AUDIO_SYNC_FILTER);
  }
  const channelPlan = await planAudioChannels(
    stage.audioLimitSpec,
    stage.audioLimitSpec !== undefined,
    options,
    ctx.input,
    ffmpegBin,
    stage.mapping.inputLayout?.streams
  );
  audioFilters.push(...channelPlan.filters);
  audioFormatArgs.push(...channelPlan.args);
  audioFormatArgs.push(...(await audioSampleRateArgs(ctx, stage)));
  outputArgs.push(...audioFormatArgs);

  const volumeFilter = audioVolumeFilter(options);
  if (volumeFilter !== undefined) {
    audioFilters.push(volumeFilter);
  }

  const loudness = addLoudnessFilter(ctx, stage, audioFormatArgs, audioFilters);
  if (loudness.measureArguments) return loudness.measureArguments;
  addResampleFilters(ctx, { audioFormatArgs, audioFilters, resolvedAudioCodec, loudnessRate: loudness.rate });

  if (audioFilters.length > 0) {
    outputArgs.push('-filter:a', audioFilters.join(','));
  }
  return undefined;
}

async function addAudioBitrateArgs(ctx: BuildContext, stage: AudioStageInput, resolvedAudioCodec: string): Promise<void> {
  const { tgt, options, outputArgs } = ctx;
  const { audioSpec } = stage;
  if (typeof options.audio?.bitrateK === 'number') {
    if (!Number.isFinite(options.audio.bitrateK) || options.audio.bitrateK <= 0) {
      throw new InvalidMediaOptionError(`Invalid audio bitrate: ${options.audio.bitrateK}k`);
    }
    outputArgs.push('-b:a', `${Math.floor(options.audio.bitrateK)}k`);
  } else if (options.audioBitrate && /^\d+[kK]?$/.test(options.audioBitrate)) {
    outputArgs.push('-b:a', options.audioBitrate.toLowerCase().endsWith('k') ? options.audioBitrate : `${options.audioBitrate}k`);
  } else if (audioSpec && stage.specEncoderInUse) {
    if (audioSpec.defaultBitrate !== undefined) {
      outputArgs.push('-b:a', resolvedAudioCodec === 'libopus' ? await opusDefaultBitrate(ctx, stage.mapping.inputLayout?.streams) : audioSpec.defaultBitrate);
    } else if (audioSpec.defaultQuality !== undefined) {
      outputArgs.push('-q:a', audioSpec.defaultQuality);
    }
  } else if (resolvedAudioCodec === 'libvorbis') {
    // A caller-selected Vorbis codec or Ogg video target needs the same rate-safe default.
    outputArgs.push('-q:a', VORBIS_DEFAULT_QUALITY);
  } else if (resolvedAudioCodec !== 'flac' && resolvedAudioCodec !== 'pcm_s16le') {
    if (tgt === 'webm' || resolvedAudioCodec === 'libopus') {
      outputArgs.push('-b:a', await opusDefaultBitrate(ctx, stage.mapping.inputLayout?.streams));
    } else {
      outputArgs.push('-b:a', '192k');
    }
  }
}

function isValidSampleRate(rate: number): boolean {
  return Number.isFinite(rate) && rate >= MIN_AUDIO_SAMPLE_RATE && rate <= MAX_AUDIO_SAMPLE_RATE;
}

function explicitSampleRateArg(options: ConversionOptions): string[] | undefined {
  if (typeof options.audio?.sampleRate === 'number') {
    if (!isValidSampleRate(options.audio.sampleRate)) {
      throw new InvalidMediaOptionError(`Invalid audio sample rate: ${options.audio.sampleRate}. Allowed range: 8000 to 192000 Hz.`);
    }
    return ['-ar', String(options.audio.sampleRate)];
  }
  if (typeof options.audioSampleRate === 'number' && isValidSampleRate(options.audioSampleRate)) {
    return ['-ar', String(options.audioSampleRate)];
  }
  return undefined;
}

/** `-ar`: the spec's fixed rate, the request's rate, or for a spec encoder the rate the input already keeps or is brought to. */
async function audioSampleRateArgs(ctx: BuildContext, stage: AudioStageInput): Promise<string[]> {
  const { input, options, ffmpegBin } = ctx;
  const { audioSpec, specEncoderInUse } = stage;
  if (audioSpec?.fixedSampleRate !== undefined) {
    return ['-ar', String(audioSpec.fixedSampleRate)];
  }
  const explicit = explicitSampleRateArg(options);
  if (explicit !== undefined) return explicit;
  const limitSpec = stage.audioLimitSpec;
  if (limitSpec && (limitSpec.allowedSampleRates || limitSpec.maxSampleRate) && fs.existsSync(input.path)) {
    // The caller set no rate: an input the encoder codes natively keeps its rate (a forced rate makes libopus
    // code a band the signal does not have), and one it cannot code is brought into its supported set.
    const track = typeof options.audio?.track === 'number' ? options.audio.track : 0;
    const resampleRate = resampleRateFor(limitSpec, await probeAudioSampleRate(input, resolveFfprobeBinary(ffmpegBin), track, options.signal));
    return resampleRate === undefined ? [] : ['-ar', String(resampleRate)];
  }
  if (audioSpec?.defaultSampleRate !== undefined && specEncoderInUse) {
    return ['-ar', String(audioSpec.defaultSampleRate)];
  }
  return ctx.tgt === 'swf' ? ['-ar', '44100'] : [];
}

function audioVolumeFilter(options: ConversionOptions): string | undefined {
  if (typeof options.audio?.volume === 'number') {
    if (!Number.isFinite(options.audio.volume) || options.audio.volume < 0 || options.audio.volume > MAX_AUDIO_VOLUME_PERCENT) {
      throw new InvalidMediaOptionError(`Invalid audio volume: ${options.audio.volume}. Allowed range: 0 to 200%.`);
    }
    return options.audio.volume !== 100 ? `volume=${options.audio.volume / 100}` : undefined;
  }
  if (typeof options.audioVolume === 'number' && Number.isFinite(options.audioVolume) && options.audioVolume >= 0 && options.audioVolume <= MAX_AUDIO_VOLUME_PERCENT && options.audioVolume !== 100) {
    return `volume=${options.audioVolume / 100}`;
  }
  return undefined;
}

/**
 * Loudness normalisation (two passes). The measuring pass returns its complete arguments; the encode gets the
 * loudnorm filter and the measured sample rate, which the output is brought back to after loudnorm's 192 kHz.
 */
function addLoudnessFilter(
  ctx: BuildContext,
  stage: AudioStageInput,
  audioFormatArgs: string[],
  audioFilters: string[]
): { measureArguments?: string[]; rate?: number } {
  const { options, loudnessStage, globalArgs, inputArgs } = ctx;
  const { audioSpec } = stage;
  const loudnessTarget = options.audio?.loudness ? resolveLoudnessTarget(options.audio.loudness) : undefined;
  if (!loudnessTarget) return {};
  if (!loudnessStage) {
    throw new ConversionFailedError('Loudness normalisation needs its measuring pass before the encode; no measurement was given.');
  }
  const audioMaps = audioSpec ? undefined : stage.mapping.streamPlan?.audioMaps;
  if (!audioSpec && (audioMaps === undefined || audioMaps.length !== 1)) {
    throw new InvalidMediaOptionError(
      audioMaps === undefined
        ? 'Loudness normalisation needs an input file to measure.'
        : `Loudness normalisation measures one audio track; this conversion maps ${audioMaps.length}. Select one with audio.track.`
    );
  }
  if (loudnessStage.kind === 'measure') {
    const mapArgs = audioSpec ? stage.mapping.audioOnlyMapArgs : ['-vn', '-sn', '-dn', '-map', (audioMaps as string[])[0]];
    return {
      measureArguments: [
        ...globalArgs,
        ...inputArgs,
        ...mapArgs,
        ...audioFormatArgs,
        '-af', [...audioFilters, loudnormMeasureFilter(loudnessTarget)].join(','),
        '-f', 'null', '-',
      ],
    };
  }
  audioFilters.push(loudnormApplyFilter(loudnessTarget, loudnessStage.measurement));
  return { rate: loudnessStage.measurement.sampleRate };
}

/** The final resample with the chosen resampler and 16-bit dither. */
function addResampleFilters(
  ctx: BuildContext,
  audio: { audioFormatArgs: string[]; audioFilters: string[]; resolvedAudioCodec: string; loudnessRate: number | undefined }
): void {
  const { options, ffmpegBin } = ctx;
  const { audioFormatArgs, audioFilters, resolvedAudioCodec, loudnessRate } = audio;
  const requestedRate = audioFormatArgs.includes('-ar') ? Number(audioFormatArgs[audioFormatArgs.indexOf('-ar') + 1]) : undefined;
  const finalRate = requestedRate ?? loudnessRate;
  const dither = resolveDither(options.audio?.dither, resolvedAudioCodec);
  const resampler = chooseResampler(options.audio?.resampler, ffmpegBin);
  const precision = resamplePrecisionFor(resolvedAudioCodec, loudnessRate === undefined && options.audio?.resampler === undefined);
  if (precision !== undefined && finalRate !== undefined && (resampler.resampler === 'soxr' || dither !== undefined || loudnessRate !== undefined)) {
    audioFilters.push(resampleFilter(finalRate, resampler, dither, precision));
  } else if (dither !== undefined) {
    audioFilters.push(`aresample=dither_method=${dither}`);
  }
  if (dither !== undefined) {
    audioFilters.push(SIXTEEN_BIT_FORMAT_FILTER);
  }
}

