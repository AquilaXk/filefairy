import fs from 'node:fs';
import { UnsupportedOptionError, type ConversionOptions } from '../types';
import { isSameFormat } from '../format-aliases';
import { formatTrimBoundary, resolveFastStart, resolveOutputDuration } from './media-ffmpeg-container-args';
import { firstVideoStream, probeInput, probeInputStreams, resolveFfprobeBinary, type InputProbe, type InputStream } from './media-ffprobe';
import { mediaInputArgs, type MediaInput } from './media-process';
import { CHAPTER_CONTAINERS, planStreamMapping, type VideoContainer } from './media-stream-plan';

/**
 * Same-format rewrap, cross-container lossless remux, explicit `codec: 'copy'`, and lossless audio trim.
 *
 * Container tag compatibility follows FFmpeg's muxer tables:
 * - `libavformat/movenc.c` (`ff_mp4_obj_type`, `ff_codec_movvideo_tags`, `ff_codec_movaudio_tags`)
 * - `libavformat/matroskaenc.c` (`mkv_write_track`), `libavformat/mpegtsenc.c`, `libavformat/flvenc.c`
 * - `libavcodec/bsf/aac_adtstoasc.c` (ADTS-to-ASC AudioSpecificConfig conversion for ISO-BMFF/Matroska)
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

/** Copy-safe codec allow-lists for video containers (lossless remux, explicit `codec: 'copy'`, and head-anchored trims). */
export interface CopyVideoContainer {
  muxer: string;
  videoCodecs: ReadonlySet<string>;
  audioCodecs: ReadonlySet<string>;
  fastStart: boolean;
  needsAacAdtsToAsc: boolean;
  streamPlanContainer?: VideoContainer;
  /** False when automatic cross-container remux can carry B-frame negative DTS into a muxer that rejects or shifts it. */
  autoRemuxSafe?: boolean;
}

/** Copy-safe codec allow-lists for audio-only containers (lossless audio trim and cross-container audio remux). */
export interface CopyAudioContainer {
  muxer: string;
  audioCodecs: ReadonlySet<string>;
  /** Canonical codec(s) allowed for automatic cross-container remux without explicit `audio.codec: 'copy'`. */
  autoRemuxCodecs: ReadonlySet<string>;
  fastStart: boolean;
  needsAacAdtsToAsc: boolean;
  /** False when FFmpeg's stream-copy muxer leaves the original STREAMINFO duration intact on trims (raw FLAC). */
  trimCopySafe: boolean;
}

const MP4_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'mp4',
  videoCodecs: new Set(['h264', 'hevc', 'av1', 'mpeg4', 'vp9']),
  audioCodecs: new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'opus']),
  fastStart: true,
  needsAacAdtsToAsc: true,
  streamPlanContainer: 'mp4',
};

const MOV_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'mov',
  videoCodecs: new Set(['h264', 'hevc', 'av1', 'mpeg4', 'prores', 'mjpeg']),
  audioCodecs: new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_s16be']),
  fastStart: true,
  needsAacAdtsToAsc: true,
  streamPlanContainer: 'mov',
};

const MKV_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'matroska',
  videoCodecs: new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg4', 'mpeg2video', 'prores', 'theora']),
  audioCodecs: new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'ac3', 'eac3', 'dts', 'alac', 'pcm_s16le', 'pcm_s24le', 'pcm_s16be']),
  fastStart: false,
  needsAacAdtsToAsc: true,
  streamPlanContainer: 'mkv',
};

const WEBM_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'webm',
  videoCodecs: new Set(['vp8', 'vp9', 'av1']),
  audioCodecs: new Set(['opus', 'vorbis']),
  fastStart: false,
  needsAacAdtsToAsc: false,
  streamPlanContainer: 'webm',
};

const MPEGTS_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'mpegts',
  videoCodecs: new Set(['h264', 'hevc', 'mpeg2video', 'mpeg4']),
  audioCodecs: new Set(['aac', 'mp3', 'mp2', 'ac3', 'eac3']),
  fastStart: false,
  needsAacAdtsToAsc: false,
};

const FLV_COPY_CONTAINER: CopyVideoContainer = {
  muxer: 'flv',
  videoCodecs: new Set(['h264', 'flv1', 'vp6f', 'vp6a']),
  audioCodecs: new Set(['aac', 'mp3']),
  fastStart: false,
  needsAacAdtsToAsc: false,
  autoRemuxSafe: false,
};

export const COPY_VIDEO_CONTAINERS: ReadonlyMap<string, CopyVideoContainer> = new Map<string, CopyVideoContainer>([
  ['mp4', MP4_COPY_CONTAINER],
  ['m4v', MP4_COPY_CONTAINER],
  ['mov', MOV_COPY_CONTAINER],
  ['qt', MOV_COPY_CONTAINER],
  ['mkv', MKV_COPY_CONTAINER],
  ['webm', WEBM_COPY_CONTAINER],
  ['ts', MPEGTS_COPY_CONTAINER],
  ['m2ts', MPEGTS_COPY_CONTAINER],
  ['mts', MPEGTS_COPY_CONTAINER],
  ['flv', FLV_COPY_CONTAINER],
  ['f4v', FLV_COPY_CONTAINER],
]);

const IPOD_AUDIO_COPY: CopyAudioContainer = {
  muxer: 'ipod',
  audioCodecs: new Set(['aac', 'alac']),
  autoRemuxCodecs: new Set(['aac']),
  fastStart: true,
  needsAacAdtsToAsc: true,
  trimCopySafe: true,
};

const OGG_AUDIO_COPY: CopyAudioContainer = {
  muxer: 'ogg',
  audioCodecs: new Set(['vorbis', 'opus', 'flac']),
  autoRemuxCodecs: new Set(['vorbis']),
  fastStart: false,
  needsAacAdtsToAsc: false,
  trimCopySafe: true,
};

const WAV_AUDIO_COPY: CopyAudioContainer = {
  muxer: 'wav',
  audioCodecs: new Set(['pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8']),
  autoRemuxCodecs: new Set(['pcm_s16le']),
  fastStart: false,
  needsAacAdtsToAsc: false,
  // Uncompressed WAV demuxes in 4096-byte (~93 ms) packets; PCM re-muxing is a pure memcpy and keeps sample-exact trim duration.
  trimCopySafe: false,
};

export const COPY_AUDIO_CONTAINERS: ReadonlyMap<string, CopyAudioContainer> = new Map<string, CopyAudioContainer>([
  ['mp3', { muxer: 'mp3', audioCodecs: new Set(['mp3']), autoRemuxCodecs: new Set(['mp3']), fastStart: false, needsAacAdtsToAsc: false, trimCopySafe: true }],
  ['m4a', IPOD_AUDIO_COPY],
  ['m4b', IPOD_AUDIO_COPY],
  ['aac', { muxer: 'adts', audioCodecs: new Set(['aac']), autoRemuxCodecs: new Set(), fastStart: false, needsAacAdtsToAsc: false, trimCopySafe: true }],
  ['ogg', OGG_AUDIO_COPY],
  ['oga', OGG_AUDIO_COPY],
  ['opus', { muxer: 'opus', audioCodecs: new Set(['opus']), autoRemuxCodecs: new Set(['opus']), fastStart: false, needsAacAdtsToAsc: false, trimCopySafe: true }],
  ['flac', { muxer: 'flac', audioCodecs: new Set(['flac']), autoRemuxCodecs: new Set(['flac']), fastStart: false, needsAacAdtsToAsc: false, trimCopySafe: false }],
  ['wav', WAV_AUDIO_COPY],
  ['wave', WAV_AUDIO_COPY],
  ['mka', { muxer: 'matroska', audioCodecs: MKV_COPY_CONTAINER.audioCodecs, autoRemuxCodecs: MKV_COPY_CONTAINER.audioCodecs, fastStart: false, needsAacAdtsToAsc: true, trimCopySafe: true }],
]);

/** Audio formats whose payload codec is fixed, allowing fast pre-probe rejection for incompatible containers. */
const SINGLE_CODEC_AUDIO_SOURCES: ReadonlyMap<string, string> = new Map([
  ['wav', 'pcm_s16le'],
  ['wave', 'pcm_s16le'],
  ['aiff', 'pcm_s16be'],
  ['aif', 'pcm_s16be'],
  ['flac', 'flac'],
  ['mp3', 'mp3'],
  ['aac', 'aac'],
  ['opus', 'opus'],
]);

/** Source containers that may wrap AAC as ADTS frames requiring `aac_adtstoasc` into ISO-BMFF/Matroska. */
const ADTS_AAC_SOURCES: ReadonlySet<string> = new Set(['ts', 'm2ts', 'mts', 'flv', 'f4v', 'aac']);
/** Source containers eligible for automatic cross-container video remux. */
const AUTO_REMUX_VIDEO_SOURCES: ReadonlySet<string> = new Set([
  'mp4', 'm4v', 'mov', 'qt', 'mkv', 'webm', 'ts', 'm2ts', 'mts', 'flv', 'f4v', '3gp', '3gpp', '3g2', 'avi',
]);
/** HDR transfers that default tone mapping must convert to SDR unless toneMap is 'none' or copy is explicit. */
const HDR_TRANSFERS: ReadonlySet<string> = new Set(['smpte2084', 'arib-std-b67']);
/** Maximum audio-vs-video start drift (seconds) tolerated for automatic remux; larger gaps need aresample sync. */
const MAX_AUTO_REMUX_AUDIO_DELAY_SEC = 0.04;
const CHAPTER_OFFSET_DECIMALS = 6;

export function wantsVideoCopy(options: ConversionOptions): boolean {
  return (options.video?.codec as string | undefined) === 'copy' || (options.videoCodec as string | undefined) === 'copy';
}

export function wantsAudioCopy(options: ConversionOptions): boolean {
  return options.audio?.codec === 'copy';
}

export function needsAacAdtsToAsc(sourceFormat: string, targetFormat: string, audioStreams: readonly { readonly codecName?: string }[]): boolean {
  if (!ADTS_AAC_SOURCES.has(sourceFormat.toLowerCase())) return false;
  const target = COPY_VIDEO_CONTAINERS.get(targetFormat) ?? COPY_AUDIO_CONTAINERS.get(targetFormat);
  if (!target?.needsAacAdtsToAsc) return false;
  return audioStreams.some((stream) => stream.codecName === 'aac');
}

function hasVideoReencodeOptions(options: ConversionOptions): boolean {
  const v = options.video;
  if (
    v?.profile !== undefined ||
    v?.level !== undefined ||
    v?.rateControl !== undefined ||
    v?.preset !== undefined ||
    v?.fps !== undefined ||
    v?.crop !== undefined ||
    v?.rotate !== undefined ||
    v?.deinterlace === true ||
    v?.scale !== undefined
  ) {
    return true;
  }
  if (
    options.videoResolution !== undefined ||
    options.videoFps !== undefined ||
    options.videoBitrate !== undefined ||
    options.aspectRatio !== undefined ||
    options.subtitles?.mode === 'burn' ||
    options.packaging !== undefined
  ) {
    return true;
  }
  return options.toneMap === 'bt2390' || options.toneMap === 'clip';
}

function hasAudioReencodeOptions(options: ConversionOptions): boolean {
  const a = options.audio;
  if (
    a?.bitrateK !== undefined ||
    a?.channels !== undefined ||
    a?.sampleRate !== undefined ||
    a?.volume !== undefined ||
    a?.downmix !== undefined ||
    a?.loudness !== undefined ||
    a?.resampler !== undefined ||
    a?.dither !== undefined
  ) {
    return true;
  }
  return (
    options.audioBitrate !== undefined ||
    options.audioChannels !== undefined ||
    options.audioSampleRate !== undefined ||
    options.audioVolume !== undefined
  );
}

/** Rejects explicit `codec: 'copy'` requests that combine stream copy with re-encoding filters or an unsupported container. */
export function assertCopyOptionsCompatible(tgt: string, options: ConversionOptions): void {
  if (wantsVideoCopy(options)) {
    if (hasVideoReencodeOptions(options)) {
      throw new UnsupportedOptionError(
        "Video stream copy ('copy') cannot be combined with video filters, rate control, tone mapping, or re-encoding options."
      );
    }
    if (!COPY_VIDEO_CONTAINERS.has(tgt)) {
      throw new UnsupportedOptionError(`Target container '${tgt}' does not support lossless video stream copy.`);
    }
  }
  if (wantsAudioCopy(options)) {
    if (hasAudioReencodeOptions(options)) {
      throw new UnsupportedOptionError(
        "Audio stream copy ('copy') cannot be combined with audio bitrate, channel, sample rate, volume, loudness, or resampler options."
      );
    }
    if (!COPY_AUDIO_CONTAINERS.has(tgt) && !COPY_VIDEO_CONTAINERS.has(tgt)) {
      throw new UnsupportedOptionError(`Target container '${tgt}' does not support lossless audio stream copy.`);
    }
  }
}

/** Rejects explicit `video.codec: 'copy'` when the source video codec cannot be muxed into `tgt`. */
export function assertVideoCodecFitsCopyContainer(tgt: string, video: { codecName: string } | undefined): void {
  const container = COPY_VIDEO_CONTAINERS.get(tgt);
  if (!container) {
    throw new UnsupportedOptionError(`Target container '${tgt}' does not support lossless video stream copy.`);
  }
  if (video !== undefined && !container.videoCodecs.has(video.codecName)) {
    throw new UnsupportedOptionError(
      `Video codec '${video.codecName}' cannot be stream-copied into '${tgt}'.`
    );
  }
}

/** Rejects explicit `audio.codec: 'copy'` when any mapped source audio codec cannot be muxed into `tgt`. */
export function assertAudioCodecsFitCopyContainer(tgt: string, audioStreams: ReadonlyArray<{ codecName: string }>): void {
  const container = COPY_AUDIO_CONTAINERS.get(tgt) ?? COPY_VIDEO_CONTAINERS.get(tgt);
  if (!container) {
    throw new UnsupportedOptionError(`Target container '${tgt}' does not support lossless audio stream copy.`);
  }
  for (const stream of audioStreams) {
    if (!container.audioCodecs.has(stream.codecName)) {
      throw new UnsupportedOptionError(
        `Audio codec '${stream.codecName}' cannot be stream-copied into '${tgt}'.`
      );
    }
  }
}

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

function hasAnyNonCopyVideoCodec(options: ConversionOptions): boolean {
  const v = (options.video?.codec as string | undefined) ?? (options.videoCodec as string | undefined);
  return v !== undefined && v !== 'copy';
}

function hasAnyNonCopyAudioCodec(options: ConversionOptions): boolean {
  const a = options.audio?.codec;
  return a !== undefined && a !== 'copy';
}

function hasCleanRemuxOptions(options: ConversionOptions): boolean {
  return (
    !hasVideoReencodeOptions(options) &&
    !hasAudioReencodeOptions(options) &&
    !hasAnyNonCopyVideoCodec(options) &&
    !hasAnyNonCopyAudioCodec(options) &&
    !options.stripMetadata &&
    options.subtitles === undefined &&
    options.packaging === undefined
  );
}

function hasLateAudioStart(video: InputStream | undefined, audioStreams: readonly InputStream[]): boolean {
  if (video?.startTimeSec === undefined) return false;
  return audioStreams.some(
    (audio) => audio.startTimeSec !== undefined && audio.startTimeSec - video.startTimeSec! > MAX_AUTO_REMUX_AUDIO_DELAY_SEC
  );
}

function appendChapterArgs(ctx: RewrapContext, probe: InputProbe): void {
  const { input, options, inputArgs, outputArgs } = ctx;
  let chapterInput = 0;
  if (probe.timeline.chapterCount > 0 && probe.timeline.startTimeSec < 0) {
    chapterInput = inputArgs.filter((arg) => arg === '-i').length;
    inputArgs.push('-itsoffset', probe.timeline.startTimeSec.toFixed(CHAPTER_OFFSET_DECIMALS));
    const chapterTrimStart = formatTrimBoundary(options.trim?.start, 'start');
    if (chapterTrimStart !== undefined) inputArgs.push('-ss', chapterTrimStart);
    inputArgs.push(...mediaInputArgs(input));
  }
  outputArgs.push('-map_metadata', '0', '-map_chapters', String(chapterInput));
}

function canRunAudioCopyRemux(
  inputFormat: string,
  tgt: string,
  container: CopyAudioContainer,
  options: ConversionOptions,
  explicitCopy: boolean,
  sameFmt: boolean
): boolean {
  if (!hasCleanRemuxOptions(options) || options.video !== undefined || options.videoCodec !== undefined) return false;
  if (options.audio?.track === 'all') return false;
  const hasTrim = options.trim !== undefined;
  if (!hasTrim && sameFmt && !explicitCopy) return false;
  if (hasTrim && !container.trimCopySafe) {
    if (explicitCopy) {
      throw new UnsupportedOptionError(
        `Lossless audio trim copy is not supported for '${tgt}' because the muxer preserves the untrimmed stream duration.`
      );
    }
    return false;
  }
  if (!explicitCopy) {
    const fixedSourceCodec = SINGLE_CODEC_AUDIO_SOURCES.get(inputFormat.toLowerCase());
    const allowedCodecs = !sameFmt ? container.autoRemuxCodecs : container.audioCodecs;
    if (fixedSourceCodec !== undefined && !allowedCodecs.has(fixedSourceCodec)) return false;
  }
  return true;
}

function selectCopyAudioStream(
  probe: InputProbe,
  tgt: string,
  container: CopyAudioContainer,
  trackIndex: number,
  explicitCopy: boolean,
  sameFmt: boolean
): InputStream | undefined {
  const audioStreams = probe.streams.filter((stream) => stream.type === 'audio');
  if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex >= audioStreams.length) return undefined;
  const audio = audioStreams[trackIndex];
  if (audio.undecodable === true && !explicitCopy) return undefined;
  const allowedCodecs = !sameFmt && !explicitCopy ? container.autoRemuxCodecs : container.audioCodecs;
  if (!allowedCodecs.has(audio.codecName)) {
    if (explicitCopy) assertAudioCodecsFitCopyContainer(tgt, [audio]);
    return undefined;
  }
  return audio;
}

async function audioCopyRemuxArguments(
  ctx: RewrapContext,
  outputPath: string,
  addTrimInputArgs: (ctx: RewrapContext) => void
): Promise<string[] | undefined> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  const container = COPY_AUDIO_CONTAINERS.get(tgt);
  if (!container || !fs.existsSync(input.path)) return undefined;
  const explicitCopy = wantsAudioCopy(options);
  const sameFmt = isSameFormat(input.format, tgt);
  if (!canRunAudioCopyRemux(input.format, tgt, container, options, explicitCopy, sameFmt)) return undefined;

  const probe = await probeInput(input, resolveFfprobeBinary(ffmpegBin), options.signal);
  const trackIndex = typeof options.audio?.track === 'number' ? options.audio.track : 0;
  const audio = selectCopyAudioStream(probe, tgt, container, trackIndex, explicitCopy, sameFmt);
  if (!audio) return undefined;

  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) outputArgs.push('-t', String(outputDuration));
  outputArgs.push('-vn', '-sn', '-dn', '-map', `0:${audio.index}`, '-c:a', 'copy');
  if (needsAacAdtsToAsc(input.format, tgt, [audio])) outputArgs.push('-bsf:a', 'aac_adtstoasc');
  if (resolveFastStart(options, tgt, container.fastStart)) outputArgs.push('-movflags', '+faststart');
  outputArgs.push('-f', container.muxer);
  return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
}

function isVideoRemuxEligible(
  inputFormat: string,
  tgt: string,
  container: CopyVideoContainer,
  options: ConversionOptions
): { eligible: boolean; fullExplicitCopy: boolean; explicitVideo: boolean; explicitAudio: boolean } {
  const explicitVideo = wantsVideoCopy(options);
  const explicitAudio = wantsAudioCopy(options);
  const sameFmt = isSameFormat(inputFormat, tgt);
  const hasTrim = options.trim !== undefined;
  const autoEligible =
    container.autoRemuxSafe !== false && (
      (!sameFmt && AUTO_REMUX_VIDEO_SOURCES.has(inputFormat.toLowerCase()) && (!hasTrim || isHeadAnchoredTrim(options))) ||
      (sameFmt && isHeadAnchoredTrim(options) && container.streamPlanContainer !== undefined)
    );
  const fullExplicitCopy = explicitVideo && (!hasAnyNonCopyAudioCodec(options) || explicitAudio);
  return { eligible: autoEligible || fullExplicitCopy, fullExplicitCopy, explicitVideo, explicitAudio };
}

function autoVideoRemuxBlocked(
  video: InputStream | undefined,
  mappedAudio: readonly InputStream[],
  options: ConversionOptions
): boolean {
  if (video?.colorTransfer !== undefined && HDR_TRANSFERS.has(video.colorTransfer) && options.toneMap !== 'none') return true;
  if (video !== undefined && (video.rotation !== 0 || video.cropped === true)) return true;
  if (mappedAudio.some((stream) => stream.undecodable === true)) return true;
  return hasLateAudioStart(video, mappedAudio);
}

function checkCopyStreamCompatibility(
  tgt: string,
  container: CopyVideoContainer,
  video: InputStream | undefined,
  mappedAudio: readonly InputStream[],
  explicitVideo: boolean,
  explicitAudio: boolean
): boolean {
  if (video !== undefined && !container.videoCodecs.has(video.codecName)) {
    if (explicitVideo) assertVideoCodecFitsCopyContainer(tgt, video);
    return false;
  }
  if (!mappedAudio.every((stream) => container.audioCodecs.has(stream.codecName))) {
    if (explicitAudio) assertAudioCodecsFitCopyContainer(tgt, mappedAudio);
    return false;
  }
  return true;
}

function appendVideoCopyOutputArgs(params: {
  ctx: RewrapContext;
  container: CopyVideoContainer;
  probe: InputProbe;
  plan: ReturnType<typeof planStreamMapping> | undefined;
  video: InputStream | undefined;
  mappedAudio: readonly InputStream[];
}): void {
  const { ctx, container, probe, plan, video, mappedAudio } = params;
  const { input, tgt, options, outputArgs } = ctx;
  if (plan) {
    for (const operand of plan.maps) outputArgs.push('-map', operand);
    if (CHAPTER_CONTAINERS.has(tgt)) appendChapterArgs(ctx, probe);
    for (const { outputIndex, name } of plan.handlerNames) {
      outputArgs.push(`-metadata:s:${outputIndex}`, `handler_name=${name}`);
    }
    if (plan.subtitleCodec) outputArgs.push('-c:s', plan.subtitleCodec);
  } else {
    if (video !== undefined) outputArgs.push('-map', `0:${video.index}`);
    if (mappedAudio.length > 0) outputArgs.push('-map', `0:${mappedAudio[0].index}`);
  }
  if (video !== undefined) outputArgs.push('-c:v', 'copy');
  if (mappedAudio.length > 0) {
    outputArgs.push('-c:a', 'copy');
    if (needsAacAdtsToAsc(input.format, tgt, mappedAudio)) outputArgs.push('-bsf:a', 'aac_adtstoasc');
  }
  if (resolveFastStart(options, tgt, container.fastStart)) outputArgs.push('-movflags', '+faststart');
  outputArgs.push('-f', container.muxer);
}

async function videoCopyRemuxArguments(
  ctx: RewrapContext,
  outputPath: string,
  addTrimInputArgs: (ctx: RewrapContext) => void
): Promise<string[] | undefined> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  const container = COPY_VIDEO_CONTAINERS.get(tgt);
  if (!container || !fs.existsSync(input.path) || !hasCleanRemuxOptions(options)) return undefined;

  const { eligible, fullExplicitCopy, explicitVideo, explicitAudio } = isVideoRemuxEligible(input.format, tgt, container, options);
  if (!eligible) return undefined;

  const probe = await probeInput(input, resolveFfprobeBinary(ffmpegBin), options.signal);
  const plan = container.streamPlanContainer
    ? planStreamMapping({
        streams: probe.streams,
        container: container.streamPlanContainer,
        audioTrack: options.audio?.track,
        burnSubtitles: false,
        hasChapters: probe.timeline.chapterCount > 0,
      })
    : undefined;

  const video = firstVideoStream(probe.streams);
  const mappedAudio = plan
    ? plan.audioMaps.map((operand) => probe.streams.find((s) => `0:${s.index}` === operand)).filter((s): s is InputStream => s !== undefined)
    : probe.streams.filter((stream) => stream.type === 'audio').slice(0, 1);

  if (video === undefined && (!fullExplicitCopy || mappedAudio.length === 0)) return undefined;
  if (!fullExplicitCopy && autoVideoRemuxBlocked(video, mappedAudio, options)) return undefined;
  if (!checkCopyStreamCompatibility(tgt, container, video, mappedAudio, explicitVideo, explicitAudio)) return undefined;

  addTrimInputArgs(ctx);
  inputArgs.push(...mediaInputArgs(input));
  const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
  if (outputDuration !== undefined) outputArgs.push('-t', String(outputDuration));
  appendVideoCopyOutputArgs({ ctx, container, probe, plan, video, mappedAudio });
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
 * Builds lossless rewrap, cross-container remux, or audio trim copy arguments when eligible, or returns
 * undefined to hand the request to the transcoding builder. Explicit `codec: 'copy'` violations fail closed.
 */
export async function rewrapArguments(ctx: RewrapContext, outputPath: string, addTrimInputArgs: (ctx: RewrapContext) => void): Promise<string[] | undefined> {
  const { input, tgt, options, ffmpegBin, globalArgs, inputArgs, outputArgs } = ctx;
  assertCopyOptionsCompatible(tgt, options);
  const container = rewrapContainerFor(input.format, tgt, options);
  if (container !== undefined) {
    addTrimInputArgs(ctx);
    inputArgs.push(...mediaInputArgs(input));
    const outputDuration = await resolveOutputDuration(options, input, ffmpegBin);
    if (outputDuration !== undefined) outputArgs.push('-t', String(outputDuration));
    const streams = await probeInputStreams(input, resolveFfprobeBinary(ffmpegBin), options.signal);
    outputArgs.push(...rewrapStreamArgs(container, streams), '-f', container.muxer);
    return [...globalArgs, ...inputArgs, ...outputArgs, outputPath];
  }
  if (COPY_AUDIO_CONTAINERS.has(tgt)) {
    return audioCopyRemuxArguments(ctx, outputPath, addTrimInputArgs);
  }
  return videoCopyRemuxArguments(ctx, outputPath, addTrimInputArgs);
}
