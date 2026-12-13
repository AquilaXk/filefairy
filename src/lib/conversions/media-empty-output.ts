import { sandboxOutputSize } from '../security/sandbox-output';
import { ConversionFailedError, EmptyAudioInputError } from '../types';
import { FFPROBE_TIMEOUT_MS, type FfprobePath, resolveFfprobeBinary } from './media-ffprobe';
import { type MediaInput, openMediaInput, runFfprobeAsync } from './media-process';

/**
 * Why an FFmpeg run wrote an empty or unreadable file. A target format without a file header (ADTS, the `.aac` target)
 * holds one frame after another, so an input with no audio samples gives an empty file. For `.m4a`, `.mp3`, `.opus` and
 * `.ogg` FFmpeg writes a few hundred bytes (a movie box without a track, a tag without a frame, or stream headers
 * without an audio page) that no reader opens, and no valid empty file of those formats comes out of FFmpeg. Both are
 * facts about the input and are refused by name. Container targets can also emit a header-only stub with zero streams
 * when a demuxer finds no decodable frames (for example, a 261-byte trackless MP4). Any other cause keeps the plain
 * error of an empty output.
 */

/** Targets that get a file nothing opens from an input without samples. */
const UNREADABLE_WHEN_EMPTY_TARGETS: ReadonlySet<string> = new Set(['m4a', 'mp3', 'opus', 'ogg']);
/** Container targets where a tiny output (< SMALL_OUTPUT_BYTES) is probed to reject 0-stream stubs. */
const CONTAINER_OUTPUT_TARGETS: ReadonlySet<string> = new Set([
  'mp4', 'mov', 'm4v', '3gp', '3gpp', '3g2', 'f4v', 'm4a', 'm4b',
  'mkv', 'mka', 'webm', 'weba', 'avi', 'flv',
  'ogg', 'oga', 'ogv', 'opus',
  'ts', 'mts', 'm2ts', 'mpg', 'mpeg', 'vob',
  'asf', 'wmv', 'wma', 'mxf', 'rm',
]);
/**
 * Output size under which one of those targets is looked at: such an empty output is 135 to 261 bytes, or 2.6 KB with
 * Vorbis headers. The size only decides whether the input or output is probed (a larger file is never probed); the answer
 * comes from the probed streams/packets, so a small real file is not refused.
 */
const SMALL_OUTPUT_BYTES = 8 * 1024;

const PROBE_MAX_BYTES = 64 * 1024;
/** `%+#1` reads from the start up to one packet, so a probe costs the same for a 1 KB file and a 500 MB one. */
const READ_FIRST_PACKET = '%+#1';

/** Shape of the ffprobe report: the audio streams, and the packets read from the start of the file. */
interface FirstPacketReport {
  streams?: unknown[];
  packets?: unknown[];
}

/**
 * Audio packets ffprobe reads from the start of the file, at most one, or undefined when the file has no audio stream
 * or ffprobe cannot read it. Zero means an audio stream with no packet in it.
 */
export async function audioPacketsAtStart(input: MediaInput, ffprobe: FfprobePath): Promise<number | undefined> {
  const run = await runFfprobeAsync(
    ffprobe,
    ['-v', 'error', '-select_streams', 'a', '-read_intervals', READ_FIRST_PACKET, '-show_entries', 'stream=index:packet=stream_index', '-of', 'json'],
    input,
    { timeoutMs: FFPROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BYTES }
  );
  if (!run.ok) return undefined;
  let report: FirstPacketReport;
  try {
    report = JSON.parse(run.stdout) as FirstPacketReport;
  } catch {
    return undefined;
  }
  if ((report.streams ?? []).length === 0) return undefined;
  return (report.packets ?? []).length;
}

type ContainerProbeVerdict = 'ok' | 'no-streams' | 'no-packets' | 'unreadable' | 'unknown';

/** Inspects a small written container output for at least one stream and one packet. */
async function inspectOutputContainer(
  outputPath: string,
  tgt: string,
  ffprobe: FfprobePath
): Promise<ContainerProbeVerdict> {
  let outputMedia: MediaInput;
  try {
    outputMedia = openMediaInput(outputPath, tgt);
  } catch {
    return 'unknown';
  }
  const run = await runFfprobeAsync(
    ffprobe,
    ['-v', 'error', '-read_intervals', READ_FIRST_PACKET, '-show_entries', 'stream=index:packet=stream_index', '-of', 'json'],
    outputMedia,
    { timeoutMs: FFPROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BYTES }
  );
  if (!run.ok) {
    // Distinguish a real ffprobe container rejection (non-zero exit / stderr error) from a missing binary or timeout.
    return run.stderr.trim() !== '' || run.failure.startsWith('exited with status ') ? 'unreadable' : 'unknown';
  }
  try {
    const report = JSON.parse(run.stdout) as FirstPacketReport;
    if ((report.streams ?? []).length === 0) return 'no-streams';
    return (report.packets ?? []).length === 0 ? 'no-packets' : 'ok';
  } catch {
    return 'unknown';
  }
}

/** The error for a run that wrote no bytes: the named refusal when the input holds an audio stream with no packet. */
export async function emptyOutputError(input: MediaInput, ffmpegBin: string, tgt: string): Promise<Error> {
  if ((await audioPacketsAtStart(input, resolveFfprobeBinary(ffmpegBin))) === 0) return new EmptyAudioInputError(tgt);
  return new Error(`FFmpeg output is empty (0 bytes) for ${input.format} -> ${tgt}`);
}

/**
 * The error for an output of `size` bytes, or undefined when it needs none: an empty output, a small output of a target
 * that holds nothing readable for an input without samples, or a small container output with no streams, no packets,
 * or an unreadable stub header.
 */
export async function outputSizeError(
  size: number,
  input: MediaInput,
  ffmpegBin: string,
  tgt: string,
  outputPath?: string
): Promise<Error | undefined> {
  if (size === 0) return emptyOutputError(input, ffmpegBin, tgt);
  if (size >= SMALL_OUTPUT_BYTES) return undefined;
  const ffprobe = resolveFfprobeBinary(ffmpegBin);
  if (UNREADABLE_WHEN_EMPTY_TARGETS.has(tgt) && (await audioPacketsAtStart(input, ffprobe)) === 0) {
    return new EmptyAudioInputError(tgt);
  }
  if (outputPath !== undefined && CONTAINER_OUTPUT_TARGETS.has(tgt)) {
    const verdict = await inspectOutputContainer(outputPath, tgt, ffprobe);
    if (verdict === 'no-streams') {
      return new ConversionFailedError(
        `FFmpeg produced a ${size}-byte .${tgt} container with no media streams for ${input.format} -> ${tgt}.`
      );
    }
    if (verdict === 'no-packets') {
      return new ConversionFailedError(
        `FFmpeg produced a ${size}-byte .${tgt} container with no media packets for ${input.format} -> ${tgt}.`
      );
    }
    if (verdict === 'unreadable') {
      return new ConversionFailedError(
        `FFmpeg produced an unreadable ${size}-byte .${tgt} container for ${input.format} -> ${tgt}.`
      );
    }
  }
  return undefined;
}

/** Throws unless the run wrote a file with bytes and decodable container streams in it. */
export async function assertOutputWritten(
  outputPath: string,
  input: MediaInput,
  ffmpegBin: string,
  tgt: string,
  thumbnail = false
): Promise<void> {
  const size = sandboxOutputSize(outputPath);
  if (thumbnail && (size === null || size === 0)) {
    throw new ConversionFailedError('FFmpeg thumbnail extraction produced no frames for the requested timestamp.');
  }
  if (size === null) {
    throw new Error(`FFmpeg execution completed without producing expected output file "${outputPath}"`);
  }
  const failure = await outputSizeError(size, input, ffmpegBin, tgt, outputPath);
  if (failure) throw failure;
}
