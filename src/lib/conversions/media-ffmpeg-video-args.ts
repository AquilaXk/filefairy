import fs from 'node:fs';
import {
  ConversionOptions,
  EngineUnavailableError,
  InvalidMediaOptionError,
  VideoRateControl,
} from '../types';
import { probeHardwareAcceleration, probeSupportedEncoders, type HardwareAccelerationCapabilities } from './media-hw-probe';
import { resolveVideoCodec, type VideoCodecName } from './media-video-codec';
import {
  aspectReshapeFilter,
  assertTwoPassSupported,
  twoPassEncoderArgs,
  type AspectPlan,
} from './media-ffmpeg-container-args';
import {
  type StreamLayout,
  firstVideoStream,
  layoutColorTransfer,
  probeVideoColorTransfer,
  resolveFfprobeBinary,
} from './media-ffprobe';
import { DEFAULT_TONE_MAP, TONE_MAP_MODES } from './hdr-tonemap';
import { escapeFfmpegFilterPath } from './media-filter-escape';
import { pictureOf, softwareEncoderThreads } from './media-encoder-threads';
import { type Vp9Deadline, vp9DeadlineOfInput, vp9SpeedArgs } from './media-vp9-effort';
import { SDR_COLOUR_ARGS, type VideoToneMapPlan, assertZscaleAvailable, planVideoToneMap, probeVideoMaxLightLevel } from './media-hdr';
import { assertCopyOptionsCompatible, assertVideoCodecFitsCopyContainer } from './media-ffmpeg-rewrap';
import type { BuildContext, StreamMapping } from './media-ffmpeg-args';

/** Transfer characteristics of HDR video (SMPTE ST 2084 PQ and ARIB STD-B67 HLG). */
const HDR_TRANSFERS: ReadonlySet<string> = new Set(['smpte2084', 'arib-std-b67']);
/** Profiles that encode 10-bit samples; every other software profile encodes 8-bit 4:2:0. */
const TEN_BIT_PROFILES: ReadonlySet<string> = new Set(['main10', 'high10']);
const TEN_BIT_PIX_FMT = 'yuv420p10le';
const EIGHT_BIT_PIX_FMT = 'yuv420p';

export const H264_ALLOWED_PROFILES = new Set(['baseline', 'main', 'high', 'high10']);
export const H264_ALLOWED_LEVELS = new Set([
  '3.0', '3.1', '3.2', '4.0', '4.1', '4.2', '5.0', '5.1', '5.2',
  '30', '31', '32', '40', '41', '42', '50', '51', '52',
]);
export const HEVC_ALLOWED_PROFILES = new Set(['main', 'main10']);
export const AV1_ALLOWED_PROFILES = new Set(['main', '0']);

/** x264 and x265 presets a caller may name; `placebo` is left out because its cost is unbounded for a service. */
export const X26X_PRESETS: ReadonlySet<string> = new Set([
  'ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow',
]);
/** Quality/speed balance of x264 and x265 when the caller names no preset. */
export const X26X_DEFAULT_PRESET = 'medium';
/** SVT-AV1 preset: 0 is the slowest and best, 13 the fastest; 8 keeps near real-time speed with good quality. */
export const SVT_AV1_DEFAULT_PRESET = 8;
export const SVT_AV1_PRESET_RANGE = { min: 0, max: 13 } as const;
/** Buffer of a capped-CRF encode over its peak rate: two seconds of video at the cap. */
const CAPPED_CRF_BUFSIZE_FACTOR = 2;
/** Deinterlace only the frames flagged interlaced, one progressive frame per field. */
const DEINTERLACE_FILTER = 'bwdif=mode=send_field:deint=interlaced';
const SVT_AV1_ENCODER = 'libsvtav1';
const VP9_DEFAULT_CRF = 30;
const AV1_DEFAULT_CRF = 32;
const SVT_AV1_PRESET_PATTERN = /^\d{1,2}$/;

const NVENC_PRESET_MAP: Readonly<Record<string, string>> = {
  ultrafast: 'p1',
  superfast: 'p2',
  veryfast: 'p2',
  faster: 'p3',
  fast: 'p3',
  medium: 'p4',
  slow: 'p5',
  slower: 'p6',
  veryslow: 'p7',
  p1: 'p1',
  p2: 'p2',
  p3: 'p3',
  p4: 'p4',
  p5: 'p5',
  p6: 'p6',
  p7: 'p7',
};

/** x264/x265 preset: the caller's, if it is on the allow-list, otherwise the default. */
function resolveX26xPreset(requested: string | undefined): string {
  if (requested === undefined) return X26X_DEFAULT_PRESET;
  if (!X26X_PRESETS.has(requested)) {
    throw new InvalidMediaOptionError(`Invalid x264/x265 preset '${requested}'. Allowed: ${[...X26X_PRESETS].join(', ')}.`);
  }
  return requested;
}

/** NVENC preset (FFmpeg libavcodec/nvenc.c p1..p7), mapped from x264/x265 names or passed through. */
function resolveNvencPreset(requested: string | undefined): string {
  if (requested === undefined) return 'p4';
  const mapped = NVENC_PRESET_MAP[requested.toLowerCase()];
  if (!mapped) {
    throw new InvalidMediaOptionError(`Invalid NVENC preset '${requested}'. Allowed: ${[...X26X_PRESETS, 'p1..p7'].join(', ')}.`);
  }
  return mapped;
}

/** SVT-AV1 preset: an integer 0 to 13 given as the request's preset, otherwise the default. */
function resolveSvtAv1Preset(requested: string | undefined): string {
  if (requested === undefined) return String(SVT_AV1_DEFAULT_PRESET);
  const value = Number(requested);
  if (!SVT_AV1_PRESET_PATTERN.test(requested) || value < SVT_AV1_PRESET_RANGE.min || value > SVT_AV1_PRESET_RANGE.max) {
    throw new InvalidMediaOptionError(
      `Invalid AV1 preset '${requested}'. Allowed: an integer from ${SVT_AV1_PRESET_RANGE.min} (slowest) to ${SVT_AV1_PRESET_RANGE.max}.`
    );
  }
  return requested;
}

/** SVT-AV1 writes every AV1 target; a build without it answers 503 instead of failing mid-encode. */
function assertSvtAv1Available(ffmpegBin: string | null | undefined): void {
  if (!ffmpegBin) return;
  const supported = probeSupportedEncoders(ffmpegBin);
  if (supported.size > 0 && !supported.has(SVT_AV1_ENCODER)) {
    throw new EngineUnavailableError('ffmpeg', `this build has no '${SVT_AV1_ENCODER}' encoder, so AV1 video cannot be written`);
  }
}

/** Peak bitrate cap of a constant-quality encode in kbit/s, validated; undefined when the caller set none. */
function crfCapKbps(rateControl: VideoRateControl | undefined): number | undefined {
  if (rateControl?.mode !== 'crf' || rateControl.maxBitrateK === undefined) return undefined;
  const cap = rateControl.maxBitrateK;
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
    throw new InvalidMediaOptionError(`Invalid maxBitrateK ${String(cap)}. Must be a positive number of kbit/s.`);
  }
  return Math.ceil(cap);
}

/** Peak-rate arguments of a capped-CRF encode; empty when the caller set no cap. */
function cappedCrfArgs(rateControl: VideoRateControl | undefined): string[] {
  const maxrate = crfCapKbps(rateControl);
  return maxrate === undefined ? [] : ['-maxrate', `${maxrate}k`, '-bufsize', `${maxrate * CAPPED_CRF_BUFSIZE_FACTOR}k`];
}

/** libvpx-vp9 encoder and its speed settings; constant quality unless a bitrate follows. */
function vp9Args(rateControl: VideoRateControl | undefined, deadline: Vp9Deadline, threads: number | undefined): string[] {
  const args = ['-c:v', 'libvpx-vp9', ...vp9SpeedArgs(deadline)];
  if (threads !== undefined) {
    args.push('-threads', String(threads));
  }
  if (rateControl?.mode === 'crf') {
    // With a cap this is constrained quality: the quality target plus a ceiling on the bitrate.
    const cap = crfCapKbps(rateControl);
    args.push('-crf', String(rateControl.crf), '-b:v', cap === undefined ? '0' : `${cap}k`);
  } else if (!rateControl) {
    args.push('-crf', String(VP9_DEFAULT_CRF), '-b:v', '0');
  }
  return args;
}

/** SVT-AV1 encoder at the chosen preset; constant quality unless a bitrate follows. */
function svtAv1Args(rateControl: VideoRateControl | undefined, preset: string | undefined, profile: string | undefined): string[] {
  const args = ['-c:v', SVT_AV1_ENCODER, '-preset', resolveSvtAv1Preset(preset)];
  if (rateControl?.mode === 'crf') {
    args.push('-crf', String(rateControl.crf));
  } else if (!rateControl) {
    args.push('-crf', String(AV1_DEFAULT_CRF));
  }
  if (profile) {
    args.push('-profile:v', '0');
  }
  return args;
}

/** Bitrate controls shared by every video container: VBR, CBR, the capped CRF peak and the legacy videoBitrate. */
/**
 * MPEG-4 Part 2 (Xvid-compatible) constant quantiser for the avi target: 2-3 is the visually transparent
 * range of this codec; 3 keeps files moderate.
 */
const MPEG4_DEFAULT_QSCALE = 3;
/** Rate-distortion macroblock decisions, trellis quantisation, four motion vectors and AC prediction. */
const MPEG4_QUALITY_ARGS: readonly string[] = ['-mbd', 'rd', '-trellis', '2', '-flags', '+mv4+aic'];

function bitrateControlArgs(rateControl: VideoRateControl | undefined, options: ConversionOptions, codec: string): string[] {
  const args: string[] = [];
  if (rateControl?.mode === 'vbr') {
    args.push('-b:v', `${rateControl.bitrateK}k`);
    if (rateControl.maxrateK) args.push('-maxrate', `${rateControl.maxrateK}k`);
    if (rateControl.bufsizeK) args.push('-bufsize', `${rateControl.bufsizeK}k`);
  } else if (rateControl?.mode === 'cbr') {
    args.push(
      '-b:v', `${rateControl.bitrateK}k`,
      '-minrate', `${rateControl.bitrateK}k`,
      '-maxrate', `${rateControl.bitrateK}k`,
      '-bufsize', `${rateControl.bitrateK}k`
    );
  } else if (rateControl?.mode === 'crf') {
    // VP9 states its cap as the ceiling of constrained quality (see vp9Args); the others take -maxrate.
    if (codec !== 'vp9') args.push(...cappedCrfArgs(rateControl));
  } else if (typeof options.videoBitrate === 'number' && Number.isFinite(options.videoBitrate) && options.videoBitrate > 0) {
    args.push('-b:v', `${Math.floor(options.videoBitrate)}k`);
  }
  return args;
}

/** Highest output frame rate a request may name. */
export const MAX_OUTPUT_FPS = 240;
/** Output label of the filter graph that overlays a bitmap subtitle onto the picture. */
export const BURN_GRAPH_OUTPUT = '[vout]';
/** True when the request names an output frame rate (`video.fps` or the legacy `videoFps`). */
export function hasRequestedFrameRate(options: ConversionOptions): boolean {
  return options.video?.fps !== undefined || options.videoFps !== undefined;
}

/** What the video stage needs from the checks and decisions made before it. */
export interface VideoStageInput {
  aspect: AspectPlan | undefined;
  fastStart: boolean;
  twoPass: boolean;
  mapping: StreamMapping;
}

export type HardwareEncoderKind = 'nvenc' | 'vaapi' | 'videotoolbox' | 'qsv';

/** The video codec, its gates passed, and the facts the filter graph and the encoder arguments both read. */
export interface VideoPlan {
  codec: VideoCodecName;
  rateControl: VideoRateControl | undefined;
  tenBit: boolean;
  hdrToSdr: VideoToneMapPlan | undefined;
  hardware: HardwareEncoderKind | undefined;
  driDevice: string | null;
  sourcePicture: ReturnType<typeof firstVideoStream>;
  unscaledPicture: ReturnType<typeof pictureOf>;
  vp9Deadline: Vp9Deadline;
}
const HARDWARE_ENCODER_TARGETS: ReadonlySet<string> = new Set(['mp4', 'mov', 'mkv']);
const DRI_DEVICES = ['/dev/dri/renderD128', '/dev/dri/card0'] as const;
const VIDEO_RESOLUTION_SIZES: Record<string, string> = {
  '4k': '3840:2160',
  '1080p': '1920:1080',
  '720p': '1280:720',
  '480p': '854:480',
  '360p': '640:360',
};
const PRORES_PROFILE_NUMBERS: Record<string, string> = {
  proxy: '0',
  '0': '0',
  lt: '1',
  '1': '1',
  standard: '2',
  '2': '2',
  hq: '3',
  '3': '3',
  '4444': '4',
  '4': '4',
};
const DEFAULT_PRORES_PROFILE = '3';

// ---- Video ----

export async function addVideoArguments(ctx: BuildContext, stage: VideoStageInput): Promise<void> {
  const plan = await planVideo(ctx, stage);
  if (plan.codec === 'copy') {
    ctx.outputArgs.push('-c:v', 'copy');
    if (FASTSTART_VIDEO_TARGETS.has(ctx.tgt) && stage.fastStart && ctx.passStage?.pass !== 1) {
      ctx.outputArgs.push('-movflags', '+faststart');
    }
    return;
  }
  addVideoFilterArgs(ctx, plan, stage);
  addVideoEncoderArgs(ctx, plan, stage);
  if (ctx.passStage) {
    ctx.outputArgs.push(...twoPassEncoderArgs(ctx.passStage, plan.codec));
  }
}

/** Runs the video gates in their order and decides the encoder path and the picture facts. */
async function planVideo(ctx: BuildContext, stage: VideoStageInput): Promise<VideoPlan> {
  const { tgt, options, ffmpegBin } = ctx;
  const driDevice = DRI_DEVICES.find((device) => fs.existsSync(device)) ?? null;

  const videoOpts = options.video;
  const codec = resolveVideoCodec(videoOpts?.codec || options.videoCodec || (tgt === 'webm' ? 'vp9' : 'h264'));
  const sourcePicture = stage.mapping.inputLayout ? firstVideoStream(stage.mapping.inputLayout.streams) : undefined;
  if (codec === 'copy') {
    assertCopyOptionsCompatible(tgt, options);
    if (stage.mapping.inputLayout) assertVideoCodecFitsCopyContainer(tgt, sourcePicture);
    return { codec, rateControl: undefined, tenBit: false, hdrToSdr: undefined, hardware: undefined, driDevice, sourcePicture, unscaledPicture: undefined, vp9Deadline: 'good' };
  }
  assertVideoContainerGate(tgt, codec);
  assertVideoProfileAndLevel(codec, videoOpts);
  const rateControl = videoOpts?.rateControl;
  assertCrfRange(codec, rateControl);

  // Bit Depth and HDR Gate (before encoder selection, independent of available hardware)
  // Hardware surfaces upload 8-bit nv12 (VAAPI, h264_qsv), so a 10-bit profile always takes the software path.
  const tenBit = TEN_BIT_PROFILES.has((videoOpts?.profile || '').toLowerCase());
  const hdrToSdr = await planHdrToSdr(ctx, codec, tenBit, stage.mapping.inputLayout);

  // Two-pass needs the software encoders' pass logs, and explicit CRF without gpuAcceleration keeps x264/x265 RD control.
  const explicitSoftwareCrf = rateControl?.mode === 'crf' && options.gpuAcceleration !== true;
  const hardware = !options.disableHwaccel && !explicitSoftwareCrf && !tenBit && !stage.twoPass && HARDWARE_ENCODER_TARGETS.has(tgt)
    ? chooseHardwareEncoder(probeHardwareAcceleration(ffmpegBin), codec, driDevice, options.gpuAcceleration === true)
    : undefined;

  if (stage.twoPass) {
    assertTwoPassSupported(options, tgt, codec);
  }

  // The picture the encoder receives when no filter below changes its size; undefined when one may.
  const { aspect, mapping } = stage;
  const sizeUntouched = !videoOpts?.crop && !videoOpts?.scale && !aspect && !options.videoResolution && !mapping.burnBitmapStream;
  const unscaledPicture = sizeUntouched ? pictureOf(sourcePicture) : undefined;
  const vp9Deadline = vp9DeadlineOfInput({ codec, picture: unscaledPicture, layout: mapping.inputLayout, twoPass: stage.twoPass, rateRequested: hasRequestedFrameRate(options), options });
  return { codec, rateControl, tenBit, hdrToSdr, hardware, driDevice, sourcePicture, unscaledPicture, vp9Deadline };
}

function assertVideoContainerGate(tgt: string, codec: VideoCodecName): void {
  if (tgt === 'webm' && codec !== 'vp9' && codec !== 'av1') {
    throw new InvalidMediaOptionError(
      `WebM container only supports 'vp9' or 'av1' video codecs, but '${codec}' was requested.`
    );
  }
  if (codec === 'prores' && tgt !== 'mov') {
    throw new InvalidMediaOptionError(
      `ProRes video codec is only supported in 'mov' container, but '${tgt}' was requested.`
    );
  }
}

/** Profile and Level Validation Gate */
function assertVideoProfileAndLevel(codec: VideoCodecName, videoOpts: ConversionOptions['video']): void {
  if (codec === 'h264') {
    if (videoOpts?.profile && !H264_ALLOWED_PROFILES.has(videoOpts.profile.toLowerCase())) {
      throw new InvalidMediaOptionError(
        `Invalid H.264 profile '${videoOpts.profile}'. Allowed profiles: ${Array.from(H264_ALLOWED_PROFILES).join(', ')}.`
      );
    }
    if (videoOpts?.level && !H264_ALLOWED_LEVELS.has(videoOpts.level.toLowerCase())) {
      throw new InvalidMediaOptionError(
        `Invalid H.264 level '${videoOpts.level}'. Allowed levels: 3.0 to 5.2.`
      );
    }
  } else if (codec === 'hevc') {
    if (videoOpts?.profile && !HEVC_ALLOWED_PROFILES.has(videoOpts.profile.toLowerCase())) {
      throw new InvalidMediaOptionError(
        `Invalid HEVC profile '${videoOpts.profile}'. Allowed profiles: ${Array.from(HEVC_ALLOWED_PROFILES).join(', ')}.`
      );
    }
  } else if (codec === 'av1') {
    if (videoOpts?.profile && !AV1_ALLOWED_PROFILES.has(videoOpts.profile.toLowerCase())) {
      throw new InvalidMediaOptionError(
        `Invalid AV1 profile '${videoOpts.profile}'. Allowed profiles: main.`
      );
    }
  }
}

/** Rate Control Validation Gate */
function assertCrfRange(codec: VideoCodecName, rateControl: VideoRateControl | undefined): void {
  if (rateControl?.mode !== 'crf') return;
  const crf = rateControl.crf;
  if (codec === 'h264' || codec === 'hevc') {
    if (typeof crf !== 'number' || !Number.isFinite(crf) || crf < 0 || crf > 51) {
      throw new InvalidMediaOptionError(
        `CRF for ${codec.toUpperCase()} must be between 0 and 51, received ${crf}.`
      );
    }
  } else if (codec === 'vp9' || codec === 'av1') {
    if (typeof crf !== 'number' || !Number.isFinite(crf) || crf < 0 || crf > 63) {
      throw new InvalidMediaOptionError(
        `CRF for ${codec.toUpperCase()} must be between 0 and 63, received ${crf}.`
      );
    }
  } else if (codec === 'prores') {
    throw new InvalidMediaOptionError('CRF rate control is not supported for ProRes codec.');
  }
}

/**
 * PQ/HLG samples squeezed into 8 bits unchanged would corrupt the picture: they are tone mapped to SDR, or
 * refused when the request asks to keep HDR.
 */
async function planHdrToSdr(
  ctx: BuildContext,
  codec: VideoCodecName,
  tenBit: boolean,
  inputLayout: StreamLayout | undefined
): Promise<VideoToneMapPlan | undefined> {
  const { input, options, ffmpegBin } = ctx;
  const toneMapMode = options.toneMap ?? DEFAULT_TONE_MAP;
  if (!(TONE_MAP_MODES as readonly string[]).includes(toneMapMode)) {
    throw new InvalidMediaOptionError(`toneMap "${String(toneMapMode)}" is not supported; use one of ${TONE_MAP_MODES.join(', ')}.`);
  }
  if (tenBit || codec === 'prores' || inputLayout === undefined) return undefined;
  const transfer = layoutColorTransfer(inputLayout);
  if (!HDR_TRANSFERS.has(transfer)) return undefined;
  if (toneMapMode === 'none') {
    throw new InvalidMediaOptionError(
      `HDR input (transfer "${transfer}") needs a 10-bit profile such as hevc main10 when toneMap is "none"; 8-bit output without tone mapping is not supported.`
    );
  }
  assertZscaleAvailable(ffmpegBin);
  return planVideoToneMap(transfer, toneMapMode, await probeVideoMaxLightLevel(input, resolveFfprobeBinary(ffmpegBin), options.signal));
}

/** The first hardware encoder of the codec the host can open a session on, in the order NVENC, VAAPI, VideoToolbox, QSV. */
function chooseHardwareEncoder(
  hw: HardwareAccelerationCapabilities,
  codec: VideoCodecName,
  driDevice: string | null,
  allowVideotoolbox: boolean
): HardwareEncoderKind | undefined {
  if (codec !== 'h264' && codec !== 'hevc') return undefined;
  const hasEncoder = (kind: HardwareEncoderKind) => hw.supportedEncoders.has(`${codec}_${kind}`);
  if (hw.nvenc && hasEncoder('nvenc')) return 'nvenc';
  if (hw.vaapi && driDevice && hasEncoder('vaapi')) return 'vaapi';
  if (allowVideotoolbox && hw.videotoolbox && hasEncoder('videotoolbox')) return 'videotoolbox';
  if (codec === 'h264' && hw.qsv && hasEncoder('qsv')) return 'qsv';
  return undefined;
}

function rotateFilter(rot: number): string | undefined {
  if (rot === 90) return 'transpose=1';
  if (rot === 180) return 'transpose=2,transpose=2';
  if (rot === 270) return 'transpose=2';
  if (rot !== 0) {
    throw new InvalidMediaOptionError(`Invalid rotate angle ${rot}. Allowed values: 0, 90, 180, 270.`);
  }
  return undefined;
}

function scaleFilter(options: ConversionOptions): string | undefined {
  const scale = options.video?.scale;
  if (scale) {
    const { width, height, fit } = scale;
    const w = width && width > 0 ? width : -1;
    const h = height && height > 0 ? height : -1;
    if (fit === 'cover' && width && height) {
      return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
    }
    if (fit === 'stretch') {
      return `scale=${w}:${h}`;
    }
    return `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
  }
  if (options.videoResolution && options.videoResolution !== 'original' && VIDEO_RESOLUTION_SIZES[options.videoResolution]) {
    return `scale=${VIDEO_RESOLUTION_SIZES[options.videoResolution]}:force_original_aspect_ratio=decrease`;
  }
  return undefined;
}

/** One control only: the fps filter. The output option -r is never emitted next to it. */
function fpsFilter(options: ConversionOptions): string | undefined {
  const requestedFps = options.video?.fps ?? options.videoFps;
  if (requestedFps === undefined) return undefined;
  if (typeof requestedFps !== 'number' || !Number.isFinite(requestedFps) || requestedFps <= 0 || requestedFps > MAX_OUTPUT_FPS) {
    throw new InvalidMediaOptionError(`Invalid frame rate ${requestedFps}. Allowed: more than 0 and at most ${MAX_OUTPUT_FPS}.`);
  }
  return `fps=${requestedFps}`;
}

/** An external subtitle file, or a text subtitle stream of the input itself (`si` counts subtitle streams). */
function burnSubtitlesFilter(ctx: BuildContext): string {
  const { input, options } = ctx;
  const source = options.subtitles?.input ?? input.path;
  const stream = options.subtitles?.input ? '' : `:si=${options.subtitles?.streamIndex ?? 0}`;
  return `subtitles=filename=${escapeFfmpegFilterPath(source)}${stream}`;
}

/**
 * Even dimension normalization (ALWAYS LAST filter before format). A picture the header gives an even
 * size, and nothing above resizes, is already even: the filter would only add a stage to the graph.
 * A stream with a crop (container clean aperture or frame cropping) decodes to a smaller picture than it is stored at.
 */
function needsEvenDimensionFilter(plan: VideoPlan): boolean {
  const { unscaledPicture, sourcePicture } = plan;
  const alreadyEven =
    unscaledPicture !== undefined &&
    sourcePicture?.cropped !== true &&
    unscaledPicture.width % 2 === 0 &&
    unscaledPicture.height % 2 === 0;
  return !alreadyEven;
}

/**
 * Strict filter graph: bwdif -> crop -> transpose -> scale -> aspect -> fps -> HDR to SDR -> subtitles (burn)
 * -> even parity correction -> display aspect ratio -> VAAPI upload.
 */
function videoFilterChain(ctx: BuildContext, plan: VideoPlan, stage: VideoStageInput): string[] {
  const { options } = ctx;
  const videoFilters = buildAnimatedImageVideoFilters(options, stage.aspect);
  const add = (filter: string | undefined) => {
    if (filter !== undefined) videoFilters.push(filter);
  };

  // HDR to SDR after the geometry filters so fewer pixels go through the 16-bit chain, before any burn-in
  add(plan.hdrToSdr?.filter);
  if (stage.mapping.burnRequested && !stage.mapping.burnBitmapStream) {
    videoFilters.push(burnSubtitlesFilter(ctx));
  }
  if (needsEvenDimensionFilter(plan)) {
    videoFilters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }
  // Display aspect ratio without touching the pixels
  if (stage.aspect?.mode === 'dar') {
    videoFilters.push(`setdar=${stage.aspect.num}/${stage.aspect.den}`);
  }
  // Format upload (for VAAPI)
  if (plan.hardware === 'vaapi') {
    videoFilters.push('format=nv12,hwupload');
  }
  return videoFilters;
}

function addVideoFilterArgs(ctx: BuildContext, plan: VideoPlan, stage: VideoStageInput): void {
  const { outputArgs } = ctx;
  const videoFilters = videoFilterChain(ctx, plan, stage);
  const { streamPlan, burnBitmapStream } = stage.mapping;
  if (burnBitmapStream && streamPlan?.videoIndex !== undefined) {
    // Picture subtitles are overlaid at the source size, before any crop or scale moves the picture.
    outputArgs.push(
      '-filter_complex',
      `[0:${streamPlan.videoIndex}][0:${burnBitmapStream.index}]overlay=format=auto:eof_action=pass,${videoFilters.join(',')}${BURN_GRAPH_OUTPUT}`
    );
  } else if (videoFilters.length > 0) {
    outputArgs.push('-vf', videoFilters.join(','));
  }

  // Software pixel format (exclude VAAPI which uses hwupload, and ProRes which has custom 10-bit format)
  if (plan.hardware !== 'vaapi' && plan.codec !== 'prores') {
    outputArgs.push('-pix_fmt', plan.tenBit ? TEN_BIT_PIX_FMT : EIGHT_BIT_PIX_FMT);
  }
  // The SDR rendition says so in its stream tags and the encoders' VUI, on every encoder path.
  if (plan.hdrToSdr) {
    outputArgs.push(...SDR_COLOUR_ARGS);
  }
}

/**
 * Video geometry and cadence filters shared by animated image targets (`webp`, `gif`), in the same
 * canonical order as `videoFilterChain`: bwdif -> crop -> transpose -> scale -> aspect -> fps.
 */
export function buildAnimatedImageVideoFilters(
  options: ConversionOptions,
  aspect: AspectPlan | undefined
): string[] {
  const videoOpts = options.video;
  const filters: string[] = [];
  if (videoOpts?.deinterlace) filters.push(DEINTERLACE_FILTER);
  if (videoOpts?.crop) {
    const { w, h, x, y } = videoOpts.crop;
    filters.push(`crop=${w}:${h}:${x}:${y}`);
  }
  if (typeof videoOpts?.rotate === 'number') {
    const rotated = rotateFilter(videoOpts.rotate);
    if (rotated !== undefined) filters.push(rotated);
  }
  const scaled = scaleFilter(options);
  if (scaled !== undefined) filters.push(scaled);
  const reshaped = aspect ? aspectReshapeFilter(aspect) : undefined;
  if (reshaped !== undefined) filters.push(reshaped);
  const fps = fpsFilter(options);
  if (fps !== undefined) filters.push(fps);
  return filters;
}

const MP4_FAMILY_TARGETS: ReadonlySet<string> = new Set([
  'mp4', 'mov', 'mkv', 'm4v', 'f4v', 'flv', '3gp', '3gpp', '3g2', 'ts', 'm2ts', 'mts', 'qt', 'nut',
]);
const FASTSTART_VIDEO_TARGETS: ReadonlySet<string> = new Set(['mp4', 'mov', 'm4v', 'qt']);
const AVI_FAMILY_TARGETS: ReadonlySet<string> = new Set(['avi', 'divx', 'xvid']);
const WMV_FAMILY_TARGETS: ReadonlySet<string> = new Set(['wmv', 'asf', 'dvr']);
const MPEG_PS_TARGETS: ReadonlySet<string> = new Set(['mpg', 'mpeg', 'mpe', 'm2v', 'vob', 'mod', 'wtv']);
const REALMEDIA_TARGETS: ReadonlySet<string> = new Set(['rm', 'rmvb']);
const THEORA_DEFAULT_QSCALE = 7;

/** Explicit FFmpeg muxer when the output extension is not a muxer name on its own. */
const VIDEO_TARGET_MUXER_OVERRIDES: Readonly<Record<string, string>> = {
  '3gpp': '3gp',
  cavs: 'cavsvideo',
  divx: 'avi',
  dvr: 'asf',
  mod: 'mpeg',
  mpe: 'mpeg',
  qt: 'mov',
  rmvb: 'rm',
  vob: 'vob',
  xvid: 'avi',
};

function addFixedCodecVideoArgs(
  ctx: BuildContext,
  plan: VideoPlan,
  encoder: string,
  defaultQscale: number
): void {
  const { options, outputArgs } = ctx;
  outputArgs.push('-c:v', encoder);
  const rateArgs = bitrateControlArgs(plan.rateControl, options, encoder);
  outputArgs.push(...(rateArgs.length > 0 ? rateArgs : ['-q:v', String(defaultQscale)]));
}

/** Video Encoder Selection and Arguments */
function addVideoEncoderArgs(ctx: BuildContext, plan: VideoPlan, stage: VideoStageInput): void {
  const { tgt, options, passStage, outputArgs } = ctx;
  const { codec, rateControl } = plan;
  if (MP4_FAMILY_TARGETS.has(tgt)) {
    addMp4FamilyEncoderArgs(ctx, plan);
    outputArgs.push(...bitrateControlArgs(rateControl, options, codec));

    if (FASTSTART_VIDEO_TARGETS.has(tgt) && stage.fastStart && passStage?.pass !== 1) {
      outputArgs.push('-movflags', '+faststart');
    }
  } else if (tgt === 'webm') {
    addWebmEncoderArgs(ctx, plan);
    outputArgs.push(...bitrateControlArgs(rateControl, options, codec));
  } else if (AVI_FAMILY_TARGETS.has(tgt)) {
    // The MP3 encoder's priming gives the audio a negative start; shifting every stream to make it
    // non-negative moves the video by one frame in AVI (a frame lost at 0.04 s). Keep the timestamps.
    outputArgs.push('-c:v', 'mpeg4', '-vtag', 'XVID', ...MPEG4_QUALITY_ARGS, '-avoid_negative_ts', 'disabled');
    const rateArgs = bitrateControlArgs(rateControl, options, 'mpeg4');
    // Without a requested rate, constant quality instead of the encoder's 200 kbit/s default.
    outputArgs.push(...(rateArgs.length > 0 ? rateArgs : ['-q:v', String(MPEG4_DEFAULT_QSCALE)]));
  } else if (WMV_FAMILY_TARGETS.has(tgt)) {
    addFixedCodecVideoArgs(ctx, plan, 'wmv2', MPEG4_DEFAULT_QSCALE);
  } else if (tgt === 'ogv') {
    addFixedCodecVideoArgs(ctx, plan, 'libtheora', THEORA_DEFAULT_QSCALE);
  } else if (MPEG_PS_TARGETS.has(tgt) || tgt === 'mxf') {
    addFixedCodecVideoArgs(ctx, plan, 'mpeg2video', MPEG4_DEFAULT_QSCALE);
  } else if (REALMEDIA_TARGETS.has(tgt)) {
    addFixedCodecVideoArgs(ctx, plan, tgt === 'rmvb' ? 'rv20' : 'rv10', MPEG4_DEFAULT_QSCALE);
  } else if (tgt === 'swf') {
    addFixedCodecVideoArgs(ctx, plan, 'flv1', MPEG4_DEFAULT_QSCALE);
  } else if (tgt === 'dv') {
    outputArgs.push('-c:v', 'dvvideo');
  }
  const muxerOverride = VIDEO_TARGET_MUXER_OVERRIDES[tgt];
  if (muxerOverride !== undefined && passStage?.pass !== 1) {
    outputArgs.push('-f', muxerOverride);
  }
}

function addMp4FamilyEncoderArgs(ctx: BuildContext, plan: VideoPlan): void {
  const { options, ffmpegBin, passStage, outputArgs } = ctx;
  const { codec, rateControl } = plan;
  const videoOpts = options.video;
  if (codec === 'h264' || codec === 'hevc') {
    addH26xEncoderArgs(ctx, plan);
  } else if (codec === 'vp9') {
    const threads = passStage ? undefined : softwareEncoderThreads('vp9', plan.unscaledPicture);
    outputArgs.push(...vp9Args(rateControl, plan.vp9Deadline, threads));
  } else if (codec === 'av1') {
    assertSvtAv1Available(ffmpegBin);
    outputArgs.push(...svtAv1Args(rateControl, videoOpts?.preset, videoOpts?.profile));
  } else if (codec === 'prores') {
    outputArgs.push('-c:v', 'prores_ks');
    const p = videoOpts?.profile?.toLowerCase();
    const prof = p && PRORES_PROFILE_NUMBERS[p] ? PRORES_PROFILE_NUMBERS[p] : DEFAULT_PRORES_PROFILE;
    outputArgs.push(
      '-profile:v', prof,
      '-pix_fmt', prof === '4' ? 'yuva444p10le' : 'yuv422p10le'
    );
  }
}

function addWebmEncoderArgs(ctx: BuildContext, plan: VideoPlan): void {
  const { options, ffmpegBin, passStage, outputArgs } = ctx;
  const videoOpts = options.video;
  if (plan.codec === 'av1') {
    assertSvtAv1Available(ffmpegBin);
    outputArgs.push(...svtAv1Args(plan.rateControl, videoOpts?.preset, videoOpts?.profile));
  } else {
    const threads = passStage ? undefined : softwareEncoderThreads('vp9', plan.unscaledPicture);
    outputArgs.push(...vp9Args(plan.rateControl, plan.vp9Deadline, threads));
  }
}

function hasLegacyVideoBitrate(options: ConversionOptions): boolean {
  return typeof options.videoBitrate === 'number' && Number.isFinite(options.videoBitrate) && options.videoBitrate > 0;
}

function addH26xProfileAndLevelArgs(
  outputArgs: string[],
  codec: VideoCodecName,
  videoOpts: ConversionOptions['video']
): void {
  if (videoOpts?.profile) {
    outputArgs.push('-profile:v', videoOpts.profile.toLowerCase());
  }
  if (codec === 'h264' && videoOpts?.level) {
    outputArgs.push('-level', videoOpts.level);
  }
}

/** H.264 and HEVC: the hardware encoder the plan chose, else the software one. */
function addH26xEncoderArgs(ctx: BuildContext, plan: VideoPlan): void {
  const { options, globalArgs, outputArgs } = ctx;
  const { codec, rateControl, hardware, driDevice } = plan;
  const videoOpts = options.video;
  const isH264 = codec === 'h264';
  const defaultCrf = isH264 ? '23' : '26';
  const defaultVaapiQp = isH264 ? '24' : '26';
  const crfVal = rateControl?.mode === 'crf' ? String(rateControl.crf) : defaultCrf;
  const qualityControlled = rateControl?.mode === 'crf' || (!rateControl && !hasLegacyVideoBitrate(options));

  if (hardware === 'nvenc') {
    outputArgs.push('-c:v', `${codec}_nvenc`, '-preset', resolveNvencPreset(videoOpts?.preset));
    if (qualityControlled) {
      outputArgs.push('-rc', 'vbr', '-cq', crfVal, '-b:v', '0');
    }
    addH26xProfileAndLevelArgs(outputArgs, codec, videoOpts);
  } else if (hardware === 'vaapi' && driDevice) {
    globalArgs.push('-vaapi_device', driDevice);
    outputArgs.push('-filter_hw_device', driDevice, '-c:v', `${codec}_vaapi`);
    if (rateControl?.mode === 'crf') {
      outputArgs.push('-qp', String(rateControl.crf));
    } else if (!rateControl && !hasLegacyVideoBitrate(options)) {
      outputArgs.push('-qp', defaultVaapiQp);
    }
    addH26xProfileAndLevelArgs(outputArgs, codec, videoOpts);
  } else if (hardware === 'videotoolbox') {
    outputArgs.push('-c:v', `${codec}_videotoolbox`);
    if (rateControl?.mode === 'crf') {
      outputArgs.push('-q:v', String(Math.max(1, Math.min(100, Math.round(100 - rateControl.crf * 1.5)))));
    } else if (!rateControl && !hasLegacyVideoBitrate(options)) {
      outputArgs.push('-q:v', '65');
    }
    addH26xProfileAndLevelArgs(outputArgs, codec, videoOpts);
  } else if (isH264 && hardware === 'qsv') {
    outputArgs.push('-c:v', 'h264_qsv');
    if (qualityControlled) {
      outputArgs.push('-global_quality', crfVal);
    }
    addH26xProfileAndLevelArgs(outputArgs, codec, videoOpts);
  } else {
    addSoftwareH26xArgs(ctx, plan, crfVal);
  }
}

function addSoftwareH26xArgs(ctx: BuildContext, plan: VideoPlan, crfVal: string): void {
  const { options, passStage, outputArgs } = ctx;
  const { codec, rateControl } = plan;
  const videoOpts = options.video;
  outputArgs.push('-c:v', codec === 'h264' ? 'libx264' : 'libx265', '-preset', resolveX26xPreset(videoOpts?.preset));
  if (rateControl?.mode === 'crf' || !rateControl) {
    outputArgs.push('-crf', crfVal);
  }
  addH26xProfileAndLevelArgs(outputArgs, codec, videoOpts);
  // The FLV muxer stores unsigned 32-bit millisecond timestamps (libavformat/flvenc.c).
  // B-frames produce negative initial DTS, shifting short-clip duration or aborting low-fps encodes.
  if (ctx.tgt === 'flv' && codec === 'h264') {
    outputArgs.push('-bf', '0');
  }
  // Both passes of a two-pass encode must agree, and an encode held to a bitrate estimates its rate worse
  // with more threads; neither is given a count.
  const unconstrained = bitrateControlArgs(rateControl, options, codec).length === 0;
  const threads = passStage || !unconstrained ? undefined : softwareEncoderThreads(codec, plan.unscaledPicture);
  if (threads !== undefined) {
    outputArgs.push('-threads', String(threads));
  }
}

