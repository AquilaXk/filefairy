import { recordEngineOutput } from '../engine-output';
import fs from 'node:fs';
import path from 'node:path';
import { readConfigVar } from '../config';
import { activeBinaryOverride } from '../runtime/binary-overrides';
import {
  ConversionFailedError,
  EngineUnavailableError,
  MediaProbeError,
  NoVideoStreamError,
  TooManyMediaStreamsError,
  UnprocessableMediaInputError,
} from '../types';
import { explainProbeFailure } from './media-decode-failures';
import { assertInputPixels } from './image-input-limits';
import { type MediaInput, type ToolRun, runFfprobeAsync } from './media-process';
import { findUndecodableAudio } from './media-undecodable-audio';
import { type LayoutStream, readMp4Layout } from './mp4-layout';
import { readWavPcmInfo } from './wav-header';

/**
 * ffprobe access for the media conversions: the binary lookup, the scalar probes the argument
 * builders use, and bounded JSON probes of the stream list and the first video stream.
 */

let cachedFfprobeBin: string | null = null;
function getInternalFfprobe(): string | null {
  const selected = activeBinaryOverride('FFPROBE_PATH');
  if (selected !== undefined) return fs.existsSync(selected) ? selected : null;
  const envPath = readConfigVar('FFPROBE_PATH');
  if (envPath) return fs.existsSync(envPath) ? envPath : null;
  if (cachedFfprobeBin !== null) return cachedFfprobeBin || null;
  const fixedLocations = [
    '/usr/bin/ffprobe',
    '/usr/local/bin/ffprobe',
    '/opt/homebrew/bin/ffprobe',
    '/bin/ffprobe',
  ];
  for (const loc of fixedLocations) {
    if (fs.existsSync(loc)) {
      cachedFfprobeBin = loc;
      return loc;
    }
  }
  cachedFfprobeBin = '';
  return null;
}

/** Path of an ffprobe binary. Branded so an ffmpeg path cannot be passed by mistake. */
export type FfprobePath = string & { readonly __brand: 'FfprobePath' };

export const FFPROBE_TIMEOUT_MS = 10_000;
/** The JSON of a 64-stream file with long tags stays far below this; a larger report is not a media file. */
const MAX_FFPROBE_JSON_BYTES = 4 * 1024 * 1024;
/** Output limit of a probe that prints a few values, as Node's default for a synchronous child. */
const MAX_FFPROBE_SCALAR_BYTES = 1024 * 1024;
/** Most streams one conversion maps. Probing and `-map` lists grow with the stream count, so it is bounded. */
export const MAX_MAPPED_STREAMS = 64;
/** Highest frame rate accepted from a probe; a larger r_frame_rate is a timebase artefact of variable-rate input. */
export const MAX_PROBED_FPS = 240;
/** r_frame_rate and avg_frame_rate that differ by more than this share mean variable frame rate. */
const VFR_RATE_TOLERANCE = 0.01;
const FRAME_RATE_PATTERN = /^(\d{1,9})\/(\d{1,9})$/;
const QUARTER_TURN_DEGREES = 90;
const HALF_TURN_DEGREES = 180;
const BITS_PER_KILOBIT = 1000;

/**
 * The ffprobe binary that belongs to an ffmpeg installation: the sibling of `ffmpegBin` when present, otherwise
 * `FFPROBE_PATH` or a standard location; null when none exists.
 */
export function findFfprobeBinary(ffmpegBin?: string | null): FfprobePath | null {
  const selected = activeBinaryOverride('FFPROBE_PATH');
  if (selected !== undefined) return fs.existsSync(selected) ? (selected as FfprobePath) : null;
  const override = readConfigVar('FFPROBE_PATH');
  if (override) return fs.existsSync(override) ? (override as FfprobePath) : null;
  if (ffmpegBin) {
    const sibling = path.join(path.dirname(ffmpegBin), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(sibling)) {
      return sibling as FfprobePath;
    }
  }
  return getInternalFfprobe() as FfprobePath | null;
}

/** findFfprobeBinary for a conversion, which cannot run without one: throws EngineUnavailableError when none exists. */
export function resolveFfprobeBinary(ffmpegBin?: string | null): FfprobePath {
  const found = findFfprobeBinary(ffmpegBin);
  if (found === null) {
    throw new EngineUnavailableError('ffprobe', 'ffprobe is required to inspect media streams but was not found.');
  }
  return found;
}

/** The error for an input ffprobe could not open: the codec the build lacks when that is why, otherwise a fixed sentence (ffprobe's report goes to the server log). */
async function probeFailure(ffprobe: FfprobePath, input: MediaInput, detail: string): Promise<ConversionFailedError> {
  const explained = await explainProbeFailure(ffprobe, input);
  if (explained) return explained;
  recordEngineOutput('ffprobe', 'inspect', detail);
  return new ConversionFailedError('ffprobe could not inspect the input media: it is damaged or is not in the declared format.');
}

async function probeScalar(ffprobe: FfprobePath, input: MediaInput, args: string[], signal?: AbortSignal): Promise<string> {
  const run = await runFfprobeAsync(ffprobe, ['-v', 'error', ...args, '-of', 'default=noprint_wrappers=1:nokey=1'], input, {
    timeoutMs: FFPROBE_TIMEOUT_MS,
    maxBuffer: MAX_FFPROBE_SCALAR_BYTES,
    signal,
  });
  if (!run.ok) throw await probeFailure(ffprobe, input, run.failure);
  return run.stdout.trim();
}

/**
 * Number of channels in the selected audio stream (the first by default), or 0 when the file has no audio stream.
 * Throws when ffprobe cannot read the file instead of reporting a silent input. A WAVE file with uncompressed
 * samples answers from its header, without a process.
 */
export async function probeAudioChannels(
  input: MediaInput,
  ffprobe: FfprobePath,
  streamIndex = 0,
  signal?: AbortSignal
): Promise<number> {
  const wav = readWavPcmInfo(input.path);
  if (wav !== null) return streamIndex === 0 ? wav.channels : 0;
  const out = await probeScalar(
    ffprobe,
    input,
    ['-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=channels'],
    signal
  );
  if (out === '') {
    return 0;
  }
  const parsed = Number.parseInt(out, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConversionFailedError(`ffprobe reported an invalid audio channel count: "${out}"`);
  }
  return parsed;
}

/** Number of audio streams in the file; 0 when it has none. Throws when ffprobe cannot read the file. */
export async function probeAudioStreamCount(
  input: MediaInput,
  ffprobe: FfprobePath,
  signal?: AbortSignal
): Promise<number> {
  // A WAVE file with uncompressed samples has exactly one audio stream; its header says so without a process.
  if (readWavPcmInfo(input.path) !== null) return 1;
  const out = await probeScalar(ffprobe, input, ['-select_streams', 'a', '-show_entries', 'stream=index'], signal);
  return out === '' ? 0 : out.split('\n').length;
}

/**
 * Sample rate in Hz of the selected audio stream (the first by default), or 0 when it has none. A WAVE file with
 * uncompressed samples answers from its header, without a process.
 */
export async function probeAudioSampleRate(
  input: MediaInput,
  ffprobe: FfprobePath,
  streamIndex = 0,
  signal?: AbortSignal
): Promise<number> {
  const wav = readWavPcmInfo(input.path);
  if (wav !== null) return streamIndex === 0 ? wav.sampleRate : 0;
  const out = await probeScalar(
    ffprobe,
    input,
    ['-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate'],
    signal
  );
  if (out === '') {
    return 0;
  }
  const parsed = Number.parseInt(out, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UnprocessableMediaInputError(
      `The audio stream a:${streamIndex} cannot be decoded: ffprobe could not read its sample rate ("${out}"), so its data is damaged or is not the codec it declares.`
    );
  }
  return parsed;
}

export type InputStreamType = 'video' | 'audio' | 'subtitle' | 'attachment' | 'data';

export interface InputStream {
  /** Absolute stream index in the input; `-map 0:<index>` selects exactly this stream. */
  index: number;
  type: InputStreamType;
  codecName: string;
  /** Cover art stored as a video stream (disposition attached_pic); it is not a video track. */
  attachedPicture: boolean;
  /** Display-matrix rotation in degrees, counter-clockwise as ffprobe reports it; 0 when absent. */
  rotation: number;
  width?: number;
  height?: number;
  frameRate?: { num: number; den: number };
  /** Rate averaged over the stream (frames / duration), when it differs from the base rate. */
  averageFrameRate?: { num: number; den: number };
  bitRateK?: number;
  /** Channels of an audio stream, when the prober or the container's sound description states them. */
  channels?: number;
  /** Track title from the stream's tags, when it has one. */
  title?: string;
  /** Language tag (usually ISO 639-2, such as `eng`), when the stream has one. */
  language?: string;
  /** Transfer characteristic of a video stream (`bt709`, `smpte2084`, `arib-std-b67`), when the stream states one. */
  colorTransfer?: string;
  /** True when the container or stream cuts the shown picture out of the stored one (frame cropping, clean aperture). */
  cropped?: boolean;
  /** Frames of a video stream when the file header counts them (the sample table of an MP4); not read from ffprobe. */
  frameCount?: number;
  /** An audio stream that states no sample rate and of which none of the first packets decodes (see findUndecodableAudio). */
  undecodable?: boolean;
  /** Stream start time in seconds as ffprobe reports it, when finite. */
  startTimeSec?: number;
}

interface RawStream {
  index?: unknown;
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
  r_frame_rate?: unknown;
  avg_frame_rate?: unknown;
  bit_rate?: unknown;
  sample_rate?: unknown;
  channels?: unknown;
  start_time?: unknown;
  disposition?: { attached_pic?: unknown };
  tags?: { title?: unknown; language?: unknown };
  color_transfer?: unknown;
  side_data_list?: Array<{ rotation?: unknown; side_data_type?: unknown }>;
}

const STREAM_TYPES: Readonly<Record<string, InputStreamType>> = {
  video: 'video',
  audio: 'audio',
  subtitle: 'subtitle',
  attachment: 'attachment',
  data: 'data',
};

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseFrameRate(value: unknown): { num: number; den: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = FRAME_RATE_PATTERN.exec(value);
  if (!match) return undefined;
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (num <= 0 || den <= 0 || num / den > MAX_PROBED_FPS) return undefined;
  return { num, den };
}

function displayRotation(raw: RawStream): number {
  for (const entry of raw.side_data_list ?? []) {
    if (typeof entry.rotation === 'number' && Number.isFinite(entry.rotation)) {
      return entry.rotation;
    }
  }
  return 0;
}

const FRAME_CROPPING_SIDE_DATA = 'Frame Cropping';

function hasFrameCropping(raw: RawStream): boolean {
  return (raw.side_data_list ?? []).some((entry) => entry.side_data_type === FRAME_CROPPING_SIDE_DATA);
}

function toInputStream(raw: RawStream): InputStream {
  const index = typeof raw.index === 'number' && Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : undefined;
  if (index === undefined) {
    throw new MediaProbeError('ffprobe reported a stream without an index.');
  }
  const type = typeof raw.codec_type === 'string' && Object.hasOwn(STREAM_TYPES, raw.codec_type)
    ? STREAM_TYPES[raw.codec_type]
    : 'data';
  const bitRate = typeof raw.bit_rate === 'string' ? Number(raw.bit_rate) : Number.NaN;
  const startTimeSec = typeof raw.start_time === 'string' ? Number(raw.start_time) : Number.NaN;
  return {
    index,
    type,
    codecName: typeof raw.codec_name === 'string' ? raw.codec_name : 'unknown',
    attachedPicture: raw.disposition?.attached_pic === 1,
    rotation: displayRotation(raw),
    width: positiveInt(raw.width),
    height: positiveInt(raw.height),
    frameRate: parseFrameRate(raw.r_frame_rate),
    averageFrameRate: parseFrameRate(raw.avg_frame_rate),
    bitRateK: Number.isFinite(bitRate) && bitRate > 0 ? Math.round(bitRate / BITS_PER_KILOBIT) : undefined,
    channels: type === 'audio' ? positiveInt(raw.channels) : undefined,
    title: typeof raw.tags?.title === 'string' && raw.tags.title !== '' ? raw.tags.title : undefined,
    language: typeof raw.tags?.language === 'string' && raw.tags.language !== '' ? raw.tags.language : undefined,
    colorTransfer: typeof raw.color_transfer === 'string' && raw.color_transfer !== '' ? raw.color_transfer : undefined,
    ...(hasFrameCropping(raw) ? { cropped: true } : {}),
    ...(Number.isFinite(startTimeSec) ? { startTimeSec } : {}),
  };
}

/**
 * Sets `undecodable` on the audio streams of `streams` that state no sample rate (ffprobe reads it from the first decoded frame
 * and found none while it analysed the start of the file) and of which no packet decodes when the first ones are tried.
 */
function undecodableSuspects(streams: readonly InputStream[], raw: readonly RawStream[]): InputStream[] {
  return streams.filter((stream, position) => stream.type === 'audio' && !(Number(raw[position].sample_rate) > 0));
}

function markUndecodable(suspects: readonly InputStream[], undecodable: ReadonlySet<number>): void {
  for (const stream of suspects) {
    if (undecodable.has(stream.index)) stream.undecodable = true;
  }
}

async function markUndecodableAudio(ffprobe: FfprobePath, input: MediaInput, streams: InputStream[], raw: readonly RawStream[], signal?: AbortSignal): Promise<void> {
  const suspects = undecodableSuspects(streams, raw);
  if (suspects.length === 0) return;
  markUndecodable(suspects, await findUndecodableAudio(ffprobe, input, suspects.map((stream) => stream.index), signal));
}

export interface InputTimeline {
  /** Start of the container's timeline in seconds: the earliest stream start, negative for an encoder-delay audio track. */
  startTimeSec: number;
  chapterCount: number;
}

/** Everything one ffprobe run reports about an input, so a conversion inspects the file once. */
export interface InputProbe {
  streams: InputStream[];
  timeline: InputTimeline;
  /** Container duration in seconds, when the container states a positive one. */
  durationSec?: number;
}

/** Inputs whose probe is remembered: a conversion asks for it from the planner, the metadata and the duration check. */
const PROBE_CACHE_ENTRIES = 16;
const probeCache = new Map<string, InputProbe>();

/**
 * Identity of the bytes on disk and of the demuxers they are read with: a rewritten file changes at least one of these, so its
 * probe is never reused, nor one made with another demuxer.
 */
function inputIdentity(input: MediaInput): string | undefined {
  try {
    const stat = fs.statSync(input.path);
    return [input.path, input.demuxers.join(','), stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join('\0');
  } catch {
    return undefined;
  }
}

/** Forgets every remembered probe (tests that rewrite a file in place). */
export function resetInputProbeCache(): void {
  probeCache.clear();
}

/**
 * ffprobe's report of every stream, the container start time and duration, and the chapter ids (by id only, so a
 * file with thousands of chapters stays within the JSON limit; a larger report is not a media file).
 */
const INPUT_PROBE_ARGS = ['-v', 'error', '-show_streams', '-show_entries', 'format=start_time,duration:chapter=id', '-of', 'json'];

/**
 * One ffprobe run over `input` for the stream list, the timeline and the duration, without holding the event loop; the signal of the job
 * stops it. The result is remembered for the file as it is on disk, so the planner, the metadata that names dropped streams, the argument
 * builders and the duration check of one conversion cost one process between them. More than MAX_MAPPED_STREAMS streams throws
 * TooManyMediaStreamsError, so no later step lists or maps an unbounded number of streams.
 */
export async function probeInput(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<InputProbe> {
  const identity = inputIdentity(input);
  const remembered = identity === undefined ? undefined : probeCache.get(identity);
  if (remembered) return remembered;
  const run = await runFfprobeAsync(ffprobe, INPUT_PROBE_ARGS, input, { timeoutMs: FFPROBE_TIMEOUT_MS, maxBuffer: MAX_FFPROBE_JSON_BYTES, signal });
  const { probe, raw } = await parseInputProbe(ffprobe, input, run);
  await markUndecodableAudio(ffprobe, input, probe.streams, raw, signal);
  return remember(identity, probe);
}

function remember(identity: string | undefined, probe: InputProbe): InputProbe {
  if (identity !== undefined) {
    if (probeCache.size >= PROBE_CACHE_ENTRIES) probeCache.delete(probeCache.keys().next().value as string);
    probeCache.set(identity, probe);
  }
  return probe;
}

/** The probe of ffprobe's report `run`; `raw` are its streams as ffprobe states them, which the check for undecodable audio reads. */
async function parseInputProbe(ffprobe: FfprobePath, input: MediaInput, run: ToolRun): Promise<{ probe: InputProbe; raw: RawStream[] }> {
  if (!run.ok) throw await probeFailure(ffprobe, input, run.failure);
  let parsed: { streams?: unknown; format?: { start_time?: unknown; duration?: unknown }; chapters?: unknown };
  try {
    parsed = JSON.parse(run.stdout) as typeof parsed;
  } catch {
    throw new MediaProbeError('ffprobe did not return valid JSON for the input media.');
  }
  if (!Array.isArray(parsed.streams)) {
    throw new MediaProbeError('ffprobe reported no stream list for the input media.');
  }
  if (parsed.streams.length > MAX_MAPPED_STREAMS) {
    throw new TooManyMediaStreamsError(
      `The input has ${parsed.streams.length} streams; a conversion maps at most ${MAX_MAPPED_STREAMS}.`
    );
  }
  const start = typeof parsed.format?.start_time === 'string' ? Number(parsed.format.start_time) : 0;
  const duration = typeof parsed.format?.duration === 'string' ? Number.parseFloat(parsed.format.duration) : Number.NaN;
  const raw = parsed.streams as RawStream[];
  const streams = raw.map(toInputStream);
  for (const stream of streams) {
    if (stream.width !== undefined && stream.height !== undefined) assertInputPixels(stream.width, stream.height);
  }
  return {
    raw,
    probe: {
      streams,
      timeline: {
        startTimeSec: Number.isFinite(start) ? start : 0,
        chapterCount: Array.isArray(parsed.chapters) ? parsed.chapters.length : 0,
      },
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    },
  };
}

/** The stream facts and the chapter list a conversion plans its mapping from. */
export interface StreamLayout {
  streams: LayoutStream[];
  /** Present when the input has chapters: how many, and where the container's timeline starts (negative for an encoder-delay audio track). */
  chapters?: { count: number; startTimeSec: number };
  /** Container duration in seconds, when the file states a positive one. */
  durationSec?: number;
}

/**
 * What the stream mapping of a conversion needs to know about `input`. A plain MP4 answers from its movie box
 * without a process; every other input, and every MP4 the header reader cannot describe exactly, is probed with
 * ffprobe once (the probe is remembered for the file, so the rest of the conversion reads it again at no cost).
 */
export async function probeStreamLayout(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<StreamLayout> {
  const identity = inputIdentity(input);
  if (identity === undefined || !probeCache.has(identity)) {
    const header = readMp4Layout(input.path);
    if (header !== null) {
      for (const stream of header.streams) {
        if (stream.width !== undefined && stream.height !== undefined) assertInputPixels(stream.width, stream.height);
      }
      return { streams: header.streams, durationSec: header.durationSec };
    }
  }
  const probe = await probeInput(input, ffprobe, signal);
  const { chapterCount, startTimeSec } = probe.timeline;
  const layout: StreamLayout = { streams: probe.streams, durationSec: probe.durationSec };
  return chapterCount > 0 ? { ...layout, chapters: { count: chapterCount, startTimeSec } } : layout;
}

/** Transfer characteristic of the first video stream in `layout` (e.g. `bt709`, `smpte2084`), or '' when it states none. */
export function layoutColorTransfer(layout: StreamLayout): string {
  return layout.streams.find((stream) => stream.type === 'video')?.colorTransfer ?? '';
}

/** Every stream of the input, in index order. */
export async function probeInputStreams(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<InputStream[]> {
  return (await probeInput(input, ffprobe, signal)).streams;
}

/** Start time and chapter count of the input. */
export async function probeInputTimeline(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<InputTimeline> {
  return (await probeInput(input, ffprobe, signal)).timeline;
}

/** Transfer characteristic of the first video stream (e.g. `bt709`, `smpte2084`), or '' when it states none. */
export async function probeVideoColorTransfer(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<string> {
  return (await probeInput(input, ffprobe, signal)).streams.find((stream) => stream.type === 'video')?.colorTransfer ?? '';
}

/** The first video stream that is a real video track, not cover art; undefined when the input has none. */
export function firstVideoStream<T extends LayoutStream>(streams: readonly T[]): T | undefined {
  return streams.find((stream) => stream.type === 'video' && !stream.attachedPicture);
}

/** Width and height as a player shows them: a quarter-turn display matrix swaps the stored sides. */
export function displayedSize(stream: InputStream): { width: number; height: number } | undefined {
  if (!stream.width || !stream.height) return undefined;
  const quarterTurn = Math.abs(stream.rotation) % HALF_TURN_DEGREES === QUARTER_TURN_DEGREES;
  return quarterTurn ? { width: stream.height, height: stream.width } : { width: stream.width, height: stream.height };
}

export interface VideoGeometry {
  /** Frame rate as an exact rational (30000/1001 for 29.97 fps); never rounded to an integer. */
  fpsNum: number;
  fpsDen: number;
  /** Displayed width and height in pixels (after the display-matrix rotation). */
  width: number;
  height: number;
  durationSec: number;
  /** Video bit rate in kbit/s when the container states one. */
  bitrateK?: number;
}

/**
 * The frame rate to plan keyframes around. The base rate (`r_frame_rate`) is exact for constant-rate
 * input; for variable-rate input it is a timebase artefact, so the average rate is used instead.
 */
function planningFrameRate(stream: InputStream): { num: number; den: number } | undefined {
  const base = stream.frameRate;
  const average = stream.averageFrameRate;
  if (base && average && Math.abs(base.num / base.den - average.num / average.den) > (base.num / base.den) * VFR_RATE_TOLERANCE) {
    return average;
  }
  return base ?? average;
}

/** Duration of the input container in seconds, from ffprobe; throws when it cannot be read. */
export async function probeInputDuration(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<number> {
  const out = await probeScalar(ffprobe, input, ['-show_entries', 'format=duration'], signal);
  const parsed = Number.parseFloat(out);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new MediaProbeError(`ffprobe reported an invalid duration: "${out}"`);
  }
  return parsed;
}

/**
 * Frame rate (exact rational), displayed size and duration of the first video stream. A file without a
 * video track throws NoVideoStreamError; a stream whose rate or size cannot be read throws MediaProbeError.
 */
export async function probeVideoGeometry(input: MediaInput, ffprobe: FfprobePath, signal?: AbortSignal): Promise<VideoGeometry> {
  const probe = await probeInput(input, ffprobe, signal);
  const stream = firstVideoStream(probe.streams);
  if (!stream) {
    throw new NoVideoStreamError('The input has no video stream, so it cannot be packaged for streaming.');
  }
  const size = displayedSize(stream);
  const rate = planningFrameRate(stream);
  if (!size || !rate) {
    throw new MediaProbeError('ffprobe could not read the frame rate and size of the input video stream.');
  }
  return {
    fpsNum: rate.num,
    fpsDen: rate.den,
    width: size.width,
    height: size.height,
    durationSec: probe.durationSec ?? (await probeInputDuration(input, ffprobe, signal)),
    bitrateK: stream.bitRateK,
  };
}
