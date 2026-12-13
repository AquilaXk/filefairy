import fs from 'node:fs';
import path from 'node:path';
import {
  ConversionFailedError,
  EngineUnavailableError,
  PayloadLimitError,
  UnsupportedOptionError,
  type PdfWatermarkOptions,
  type PdfWatermarkPosition,
} from '../types';
import { SandboxedBufferLimitError, SandboxedProcessError, SandboxedTimeoutError, rethrowSandboxUnavailable } from '../security/process-sandbox';
import { readSandboxOutput } from '../security/sandbox-output';
import { cleanupWorkerSandboxDir, createWorkerSandboxDir } from '../../worker/sandbox';
import { escapeFfmpegFilterPath } from './media-filter-escape';
import { getFfmpegPath, getFfprobePath } from './media';
import { mediaInputArgs, openMediaInput, runFfmpeg, runFfmpegSync, runFfprobeAsync } from './media-process';
import {
  prepareImageOverlayPng,
  renderTextWatermarkOverlayPng,
  renderTiledImageOverlayPng,
  validateWatermarkOptions,
  type ValidatedWatermarkOptions,
} from './image-watermark';

export const VIDEO_WATERMARK_FORMATS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov', 'mkv']);

const DEFAULT_VIDEO_TIMEOUT_MS = 180_000;
const FFMPEG_MEMORY_LIMIT_MB = 2048;
const FFMPEG_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const FFMPEG_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const FILTER_PROBE_TIMEOUT_MS = 5_000;
const FILTER_PROBE_MAX_BYTES = 256 * 1024;
const FFPROBE_TIMEOUT_MS = 10_000;
const FFPROBE_MAX_BYTES = 64 * 1024;
const DEFAULT_CANVAS_WIDTH = 1280;
const DEFAULT_CANVAS_HEIGHT = 720;
const MAX_CANVAS_DIM = 8192;

export interface VideoWatermarkRun {
  signal?: AbortSignal;
  timeoutMs?: number;
}

const drawtextSupportCache = new Map<string, boolean>();

function supportsDrawtextFilter(ffmpegBin: string): boolean {
  const cached = drawtextSupportCache.get(ffmpegBin);
  if (cached !== undefined) return cached;
  const run = runFfmpegSync(ffmpegBin, ['-hide_banner', '-filters'], {
    timeoutMs: FILTER_PROBE_TIMEOUT_MS,
    maxBuffer: FILTER_PROBE_MAX_BYTES,
  });
  const supported = run.ok && /\bdrawtext\b/.test(run.stdout);
  drawtextSupportCache.set(ffmpegBin, supported);
  return supported;
}

function drawtextCoords(position: PdfWatermarkPosition): { x: string; y: string } {
  switch (position) {
    case 'top-left':
      return { x: '24', y: '24' };
    case 'top-center':
      return { x: '(w-text_w)/2', y: '24' };
    case 'top-right':
      return { x: 'w-text_w-24', y: '24' };
    case 'center-left':
      return { x: '24', y: '(h-text_h)/2' };
    case 'center-right':
      return { x: 'w-text_w-24', y: '(h-text_h)/2' };
    case 'bottom-left':
      return { x: '24', y: 'h-text_h-24' };
    case 'bottom-center':
      return { x: '(w-text_w)/2', y: 'h-text_h-24' };
    case 'bottom-right':
      return { x: 'w-text_w-24', y: 'h-text_h-24' };
    case 'center':
    case 'tile':
    default:
      return { x: '(w-text_w)/2', y: '(h-text_h)/2' };
  }
}

function overlayCoords(position: PdfWatermarkPosition): { x: string; y: string } {
  switch (position) {
    case 'top-left':
      return { x: '24', y: '24' };
    case 'top-center':
      return { x: '(W-w)/2', y: '24' };
    case 'top-right':
      return { x: 'W-w-24', y: '24' };
    case 'center-left':
      return { x: '24', y: '(H-h)/2' };
    case 'center-right':
      return { x: 'W-w-24', y: '(H-h)/2' };
    case 'bottom-left':
      return { x: '24', y: 'H-h-24' };
    case 'bottom-center':
      return { x: '(W-w)/2', y: 'H-h-24' };
    case 'bottom-right':
      return { x: 'W-w-24', y: 'H-h-24' };
    case 'center':
    case 'tile':
    default:
      return { x: '(W-w)/2', y: '(H-h)/2' };
  }
}

async function probeVideoDimensions(
  inputPath: string,
  format: string,
  signal?: AbortSignal
): Promise<{ width: number; height: number }> {
  const ffprobeBin = getFfprobePath();
  if (!ffprobeBin) {
    return { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT };
  }
  const mediaInput = openMediaInput(inputPath, format);
  const run = await runFfprobeAsync(
    ffprobeBin,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json'],
    mediaInput,
    { timeoutMs: FFPROBE_TIMEOUT_MS, maxBuffer: FFPROBE_MAX_BYTES, signal }
  );
  if (!run.ok) return { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT };
  try {
    const parsed = JSON.parse(run.stdout) as { streams?: Array<{ width?: number; height?: number }> };
    const stream = parsed.streams?.[0];
    if (
      stream &&
      typeof stream.width === 'number' &&
      typeof stream.height === 'number' &&
      stream.width > 0 &&
      stream.height > 0 &&
      stream.width <= MAX_CANVAS_DIM &&
      stream.height <= MAX_CANVAS_DIM
    ) {
      return { width: Math.round(stream.width), height: Math.round(stream.height) };
    }
  } catch {
    // Fall back to default dimensions if ffprobe output cannot be parsed.
  }
  return { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT };
}

function outputCodecArgs(format: string): string[] {
  switch (format) {
    case 'webm':
      return ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-deadline', 'realtime', '-cpu-used', '4', '-c:a', 'copy', '-f', 'webm'];
    case 'mov':
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'copy', '-f', 'mov'];
    case 'mkv':
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-f', 'matroska'];
    case 'mp4':
    default:
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'copy', '-f', 'mp4'];
  }
}

interface VideoWatermarkArgsSpec {
  sandboxDir: string;
  inputPath: string;
  format: string;
  outputPath: string;
  validated: ValidatedWatermarkOptions;
  ffmpegBin: string;
  signal?: AbortSignal;
}

/**
 * Builds the shell-free FFmpeg arguments for text or image video watermarking.
 * Text watermarks use `drawtext` with `textfile=<escaped>` + `expansion=none` (zero user text inside the filtergraph)
 * when `drawtext` is available and unrotated/untiled, or a pre-rendered transparent PNG `overlay` otherwise.
 */
async function buildVideoWatermarkArgs(spec: VideoWatermarkArgsSpec): Promise<string[]> {
  const { sandboxDir, inputPath, format, outputPath, validated, ffmpegBin, signal } = spec;
  const mediaInput = openMediaInput(inputPath, format);
  const baseArgs = ['-y', '-hide_banner', '-loglevel', 'error', ...mediaInputArgs(mediaInput)];

  if (
    validated.type === 'text' &&
    validated.position !== 'tile' &&
    validated.rotation === 0 &&
    supportsDrawtextFilter(ffmpegBin)
  ) {
    const textPath = path.join(sandboxDir, 'watermark.txt');
    fs.writeFileSync(textPath, validated.text, { encoding: 'utf-8', mode: 0o600 });
    const fontSize = Math.max(6, Math.min(200, Math.round(validated.fontSize * validated.scale)));
    const opacity = Math.round(validated.opacity * 1000) / 1000;
    const { x, y } = drawtextCoords(validated.position);
    const filter =
      `drawtext=textfile=${escapeFfmpegFilterPath(textPath)}:expansion=none:` +
      `fontsize=${fontSize}:fontcolor=${validated.color.ffmpegHex}@${opacity}:x=${x}:y=${y}`;
    return [...baseArgs, '-vf', filter, '-map', '0:v:0', '-map', '0:a?', ...outputCodecArgs(format), outputPath];
  }

  const dims = await probeVideoDimensions(inputPath, format, signal);
  const overlayPath = path.join(sandboxDir, 'watermark-overlay.png');
  let xExpr = '0';
  let yExpr = '0';

  if (validated.type === 'text') {
    const png = await renderTextWatermarkOverlayPng(dims.width, dims.height, validated);
    fs.writeFileSync(overlayPath, png, { mode: 0o600 });
  } else if (validated.position === 'tile') {
    const png = await renderTiledImageOverlayPng(validated.imageBuffer!, dims.width, dims.height, validated);
    fs.writeFileSync(overlayPath, png, { mode: 0o600 });
  } else {
    const prepared = await prepareImageOverlayPng(validated.imageBuffer!, dims.width, dims.height, validated);
    fs.writeFileSync(overlayPath, prepared.buffer, { mode: 0o600 });
    const coords = overlayCoords(validated.position);
    xExpr = coords.x;
    yExpr = coords.y;
  }

  return [
    ...baseArgs,
    '-protocol_whitelist',
    'file',
    '-f',
    'image2',
    '-i',
    overlayPath,
    '-filter_complex',
    `[0:v][1:v]overlay=${xExpr}:${yExpr}:format=auto[outv]`,
    '-map',
    '[outv]',
    '-map',
    '0:a?',
    ...outputCodecArgs(format),
    outputPath,
  ];
}

/**
 * Applies a text or image watermark to a video (`mp4`, `webm`, `mov`, `mkv`) via sandboxed FFmpeg.
 */
export async function applyVideoWatermark(
  inputBuffer: Buffer,
  format: string,
  options: PdfWatermarkOptions,
  run: VideoWatermarkRun = {}
): Promise<Buffer> {
  const fmt = format.trim().replace(/^\./, '').toLowerCase();
  if (!VIDEO_WATERMARK_FORMATS.has(fmt)) {
    throw new UnsupportedOptionError(`Video watermark does not support format "${fmt}".`);
  }
  const validated = validateWatermarkOptions(options);
  run.signal?.throwIfAborted();

  const ffmpegBin = getFfmpegPath();
  if (!ffmpegBin) {
    throw new EngineUnavailableError('ffmpeg', 'FFmpeg is not installed or not in PATH.');
  }

  const sandboxDir = createWorkerSandboxDir('video-watermark');
  try {
    const inputPath = path.join(sandboxDir, `input.${fmt}`);
    const outputPath = path.join(sandboxDir, `output.${fmt}`);
    fs.writeFileSync(inputPath, inputBuffer, { mode: 0o600 });

    const args = await buildVideoWatermarkArgs({
      sandboxDir,
      inputPath,
      format: fmt,
      outputPath,
      validated,
      ffmpegBin,
      signal: run.signal,
    });
    const timeoutMs = Math.max(1_000, Math.min(DEFAULT_VIDEO_TIMEOUT_MS, run.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS));

    try {
      await runFfmpeg(ffmpegBin, args, {
        cwd: sandboxDir,
        workDir: sandboxDir,
        timeoutMs,
        maxBuffer: FFMPEG_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: FFMPEG_MAX_OUTPUT_BYTES,
        memoryLimitMb: FFMPEG_MEMORY_LIMIT_MB,
        signal: run.signal,
      });
    } catch (error) {
      if (run.signal?.aborted) throw run.signal.reason ?? error;
      rethrowSandboxUnavailable(error);
      if (error instanceof SandboxedTimeoutError) {
        throw new ConversionFailedError('Video watermark failed: processing exceeded the allowed time.');
      }
      if (error instanceof SandboxedBufferLimitError) {
        throw new PayloadLimitError('Video watermark failed: output exceeded the allowed size.');
      }
      if (error instanceof SandboxedProcessError) {
        throw new ConversionFailedError(`Video watermark failed: FFmpeg exited with status ${error.exitCode ?? 'unknown'}.`);
      }
      throw error;
    }

    const output = readSandboxOutput(outputPath);
    if (output.length === 0) {
      throw new ConversionFailedError('Video watermark failed: FFmpeg wrote an empty output file.');
    }
    return output;
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}
