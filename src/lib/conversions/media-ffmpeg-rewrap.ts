import fs from 'node:fs';
import type { ConversionOptions } from '../types';
import { isSameFormat } from '../format-aliases';
import { formatTrimBoundary, resolveFastStart, resolveOutputDuration } from './media-ffmpeg-container-args';
import { probeInputStreams, resolveFfprobeBinary, type InputStream } from './media-ffprobe';
import { mediaInputArgs, type MediaInput } from './media-process';

/**
 * Same-format pairs of containers FFmpeg has no ready encoder settings for: the file is written again into its own
 * container, which is what the options of these pairs allow (`video_codec` is `copy` only). Writing them as a
 * transcode failed twice over: an extension that is not a muxer name (`.3gpp`, `.dvr`, `.mod`, `.rmvb`) leaves
 * FFmpeg without an output format, and the AAC audio the transcode picks is refused by the MPEG program stream and
 * Ogg muxers. The muxer is named here, and each stream is copied when the muxer carries its codec and written with the
 * codec the muxer does carry where it cannot (QCELP in 3GPP2, Cook in RealMedia).
 */
interface RewrapContainer {
  /** The FFmpeg muxer that writes the container (`-f`). */
  muxer: string;
  /** The container holds sound only, so no picture is mapped. */
  audioOnly?: boolean;
  /** The container holds a raw video elementary stream only, so no sound is mapped. */
  videoOnly?: boolean;
  /** Codecs the muxer carries as they are; absent when the container carries whatever it was read with. */
  carriedAudio?: ReadonlySet<string>;
  carriedVideo?: ReadonlySet<string>;
  /** Encoder arguments for a stream the muxer cannot carry as it is. */
  audioFallback?: readonly string[];
  videoFallback?: readonly string[];
  /** FFmpeg drops packets before the first keyframe on stream copy; set when the demuxer marks none (SWF FLV1). */
  copyInitialNonKeyframes?: boolean;
}

/** The mov family muxers tag only these audio codecs; others (QCELP, EVRC) are written as AAC. */
const MOBILE_CONTAINER = {
  carriedAudio: new Set(['aac', 'amr_nb', 'amr_wb']),
  audioFallback: ['-c:a', 'aac', '-b:a', '192k'],
} as const;

/** The audio codecs the MPEG program stream muxer writes (libavformat/mpegenc.c). */
const MPEG_PROGRAM_STREAM = {
  muxer: 'mpeg',
  carriedAudio: new Set(['mp1', 'mp2', 'mp3', 'pcm_dvd', 'pcm_s16be', 'ac3', 'dts']),
  audioFallback: ['-c:a', 'mp2', '-b:a', '192k'],
} as const;

/** The RealMedia muxer carries no codec by copy (see the entries below): every stream is written again. */
const REALMEDIA_REENCODED = {
  muxer: 'rm',
  carriedVideo: new Set<string>(),
  carriedAudio: new Set<string>(),
  audioFallback: ['-c:a', 'ac3', '-b:a', '192k'],
} as const;

const REWRAP_CONTAINERS: ReadonlyMap<string, RewrapContainer> = new Map<string, RewrapContainer>([
  ['3g2', { muxer: '3g2', ...MOBILE_CONTAINER }],
  ['3gpp', { muxer: '3gp', ...MOBILE_CONTAINER }],
  // A Windows Media Center recording is an ASF file.
  ['dvr', { muxer: 'asf' }],
  // The DV muxer writes its PCM sound only; a stream of another codec is written as 16-bit PCM.
  ['dv', { muxer: 'dv', carriedAudio: new Set(['pcm_s16le']), audioFallback: ['-c:a', 'pcm_s16le'] }],
  // A camcorder MOD file is an MPEG program stream.
  ['mod', MPEG_PROGRAM_STREAM],
  ['mpeg', MPEG_PROGRAM_STREAM],
  ['mpg', MPEG_PROGRAM_STREAM],
  // An MXF file carries the picture and sound of its own container; the muxer writes the same codecs again.
  ['mxf', { muxer: 'mxf' }],
  ['ogv', { muxer: 'ogv', carriedAudio: new Set(['vorbis', 'opus', 'flac', 'speex']), audioFallback: ['-c:a', 'libvorbis', '-q:a', '4'] }],
  // The RealMedia muxer writes both extensions. It copies no stream of a RealMedia file in a form the file can be read from again: RealVideo 1.0 and
  // 2.0 packets come out with timestamps one millisecond apart (a 19 s picture of 77 frames ends at 0.077 s) and SIPR frames are written without
  // the interleaving of their superpackets, which `sipr` then refuses ("packet size (17) too small"). So the sound is always written as AC-3, the
  // muxer's own default, and the picture as the muxer's default (RealVideo 1.0) for `rm` and as RealVideo 2.0 for `rmvb`, which is what a transcode
  // of the same file gives, with the sound's length kept (an AAC track in RealMedia has no length at all).
  ['rm', { ...REALMEDIA_REENCODED, videoFallback: ['-c:v', 'rv10'] }],
  ['rmvb', { ...REALMEDIA_REENCODED, videoFallback: ['-c:v', 'rv20'] }],
  // The SWF muxer writes MP3 sound at 44.1, 22.05 or 11.025 kHz and the picture codecs it declares (FLV1, Flash Video,
  // VP6, PNG, MJPEG). Its demuxer marks no FLV1 packet as a keyframe, so a plain copy writes no picture frame unless the
  // initial non-keyframes are kept.
  [
    'swf',
    {
      muxer: 'swf',
      carriedAudio: new Set(['mp3']),
      audioFallback: ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100'],
      carriedVideo: new Set(['flv1', 'flashsv', 'vp6f', 'vp6a', 'mjpeg', 'png']),
      videoFallback: ['-c:v', 'flv1'],
      copyInitialNonKeyframes: true,
    },
  ],
  // The VOB muxer carries the codecs of the MPEG program stream family.
  ['vob', { ...MPEG_PROGRAM_STREAM, muxer: 'vob' }],
  // A Windows Media Center recording: the picture and the sound are copied (the muxer takes the MPEG-2 video and MP2, AC-3 or E-AC-3 sound those
  // recordings hold); a transcode wrote AAC sound that the file cannot be decoded from.
  ['wtv', { muxer: 'wtv' }],
  // The AMR encoder is not in every build; the narrowband stream itself is copied.
  ['amr', { muxer: 'amr', audioOnly: true }],
  // The libxavs encoder is not in the build; the raw CAVS video stream is copied into the cavsvideo muxer.
  ['cavs', { muxer: 'cavsvideo', videoOnly: true }],
]);

/** Options that ask for a different picture or sound than the one the file holds; a pair carrying one is not a rewrap. */
const REENCODE_OPTIONS = [
  'audio', 'audioBitrate', 'audioChannels', 'audioSampleRate', 'audioVolume',
  'video', 'videoResolution', 'videoFps', 'videoCodec', 'videoBitrate', 'aspectRatio', 'subtitles', 'packaging',
] as const satisfies ReadonlyArray<keyof ConversionOptions>;

/** Copy-safe codec allow-lists for head-anchored (`start === 0`) same-format video trims. */
interface TrimCopyContainer {
  muxer: string;
  videoCodecs: ReadonlySet<string>;
  audioCodecs: ReadonlySet<string>;
  fastStart: boolean;
}

const MP4_FAMILY_TRIM_COPY: TrimCopyContainer = {
  muxer: 'mp4',
  videoCodecs: new Set(['h264', 'hevc', 'av1', 'mpeg4']),
  audioCodecs: new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'opus']),
  fastStart: true,
};

const TRIM_COPY_CONTAINERS: ReadonlyMap<string, TrimCopyContainer> = new Map<string, TrimCopyContainer>([
  ['mp4', MP4_FAMILY_TRIM_COPY],
  ['mov', { ...MP4_FAMILY_TRIM_COPY, muxer: 'mov', audioCodecs: new Set([...MP4_FAMILY_TRIM_COPY.audioCodecs, 'pcm_s16le']) }],
  [
    'mkv',
    {
      muxer: 'matroska',
      videoCodecs: new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg4', 'mpeg2video']),
      audioCodecs: new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'ac3', 'eac3', 'pcm_s16le']),
      fastStart: false,
    },
  ],
  [
    'webm',
    {
      muxer: 'webm',
      videoCodecs: new Set(['vp8', 'vp9', 'av1']),
      audioCodecs: new Set(['opus', 'vorbis']),
      fastStart: false,
    },
  ],
]);

function parseTrimStartSeconds(text: string): number {
  if (text.endsWith('ms')) return Number(text.slice(0, -2)) / 1000;
  if (text.endsWith('us')) return Number(text.slice(0, -2)) / 1_000_000;
  if (text.endsWith('s')) return Number(text.slice(0, -1));
  if (!text.includes(':')) return Number(text);
  return text.split(':').map(Number).reduce((acc, part) => acc * 60 + part, 0);
}

/** True when `options.trim` starts at 0 (or omits `start`) so stream copy avoids non-keyframe start drift. */
function isHeadAnchoredTrim(options: ConversionOptions): boolean {
  if (!options.trim) return false;
  const start = formatTrimBoundary(options.trim.start, 'start');
  if (start === undefined) return true;
  const seconds = parseTrimStartSeconds(start);
  return Number.isFinite(seconds) && seconds === 0;
}

function streamsFitTrimCopy(container: TrimCopyContainer, streams: readonly InputStream[]): boolean {
  const video = streams.find((stream) => stream.type === 'video' && !stream.attachedPicture);
  if (!video || !container.videoCodecs.has(video.codecName)) return false;
  const audio = streams.find((stream) => stream.type === 'audio');
  return !audio || container.audioCodecs.has(audio.codecName);
}

async function headAnchoredTrimCopyArguments(
  ctx: RewrapContext,
  outputPath: string,
  addTrimInputArgs: (ctx: RewrapContext) => void
): Promise<string[] | undefined> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  if (!isSameFormat(input.format, tgt) || !fs.existsSync(input.path)) return undefined;
  if (REENCODE_OPTIONS.some((name) => options[name] !== undefined) || options.toneMap !== undefined || options.stripMetadata) {
    return undefined;
  }
  const container = TRIM_COPY_CONTAINERS.get(tgt);
  if (!container || !isHeadAnchoredTrim(options)) return undefined;

  const streams = await probeInputStreams(input, resolveFfprobeBinary(ffmpegBin), options.signal);
  if (!streamsFitTrimCopy(container, streams)) return undefined;

  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) outputArgs.push('-t', String(outputDuration));
  outputArgs.push('-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'copy');
  if (resolveFastStart(options, tgt, container.fastStart)) {
    outputArgs.push('-movflags', '+faststart');
  }
  outputArgs.push('-f', container.muxer);
  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

/** The container to write when the pair is a same-format rewrap of one of these containers, else undefined. */
export function rewrapContainerFor(source: string, target: string, options: ConversionOptions): RewrapContainer | undefined {
  if (!isSameFormat(source, target) || REENCODE_OPTIONS.some((name) => options[name] !== undefined)) return undefined;
  return REWRAP_CONTAINERS.get(target);
}

function codecArgs(stream: InputStream | undefined, carried: ReadonlySet<string> | undefined, fallback: readonly string[] | undefined, copy: readonly string[]): readonly string[] {
  const keeps = stream === undefined || carried === undefined || fallback === undefined || carried.has(stream.codecName);
  return keeps ? copy : fallback;
}

/** `-map` and codec arguments: the first picture and the first sound of the input. */
export function rewrapStreamArgs(container: RewrapContainer, streams: readonly InputStream[]): string[] {
  const video = streams.find((stream) => stream.type === 'video' && !stream.attachedPicture);
  const videoArgs = codecArgs(video, container.carriedVideo, container.videoFallback, ['-c:v', 'copy']);
  const copyArgs = container.copyInitialNonKeyframes ? ['-copyinkf'] : [];
  if (container.videoOnly) return ['-map', '0:v:0', ...videoArgs, ...copyArgs];
  const audio = streams.find((stream) => stream.type === 'audio');
  const audioArgs = codecArgs(audio, container.carriedAudio, container.audioFallback, ['-c:a', 'copy']);
  if (container.audioOnly) return ['-map', '0:a:0', ...audioArgs];
  return ['-map', '0:v:0?', '-map', '0:a:0?', ...videoArgs, ...audioArgs, ...copyArgs];
}

/** What a rewrap reads of the argument build: the request and the three argument lists it fills. */
interface RewrapContext {
  input: MediaInput;
  tgt: string;
  options: ConversionOptions;
  ffmpegBin?: string | null;
  globalArgs: string[];
  inputArgs: string[];
  outputArgs: string[];
}

/**
 * The arguments that write a same-format file again into its own container (see above), or undefined when the pair is not such a
 * rewrap. `addTrimInputArgs` adds the trim of the request to the input arguments.
 */
export async function rewrapArguments(ctx: RewrapContext, outputPath: string, addTrimInputArgs: (ctx: RewrapContext) => void): Promise<string[] | undefined> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  const container = rewrapContainerFor(input.format, tgt, options);
  if (container === undefined) return headAnchoredTrimCopyArguments(ctx, outputPath, addTrimInputArgs);
  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) outputArgs.push('-t', String(outputDuration));
  const streams = await probeInputStreams(input, resolveFfprobeBinary(ffmpegBin), options.signal);
  outputArgs.push(...rewrapStreamArgs(container, streams), '-f', container.muxer);
  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}
