import fs from 'node:fs';
import path from 'node:path';
import type { PdfAccess } from '../../conversions/pdf-access';
import { getFfmpegPath } from '../../conversions/media';
import { mediaInputArgs, openMediaInput, runFfmpeg } from '../../conversions/media-process';
import {
  SandboxedBufferLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  rethrowSandboxUnavailable,
} from '../../security/process-sandbox';
import { readSandboxResult } from '../../security/sandbox-output';
import { cleanupWorkerSandboxDir, createWorkerSandboxDir } from '../../../worker/sandbox';
import { EngineUnavailableError, RefusedMediaInputError } from '../../types';
import { MetadataFieldError, MetadataWriteUnsupportedError } from './errors';

export type MediaMetadataFormat = 'mp4' | 'mp3';

export const ALLOWED_MEDIA_METADATA_KEYS = [
  'title',
  'artist',
  'album',
  'album_artist',
  'genre',
  'date',
  'year',
  'comment',
  'composer',
  'track',
  'copyright',
  'description',
  'encoder',
] as const;

export type MediaMetadataKey = (typeof ALLOWED_MEDIA_METADATA_KEYS)[number];

const ALLOWED_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_MEDIA_METADATA_KEYS);
const ALLOWED_GROUP_PREFIXES: ReadonlySet<string> = new Set([
  'quicktime',
  'id3',
  'media',
  'itemlist',
  'keys',
  'userdata',
  'mp4',
  'mp3',
]);
const FORBIDDEN_TAG_CHARS = /[\0\r\n]/;
const MEDIA_WRITE_TIMEOUT_MS = 60_000;
const FFMPEG_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const FFMPEG_MIN_OUTPUT_BYTES = 64 * 1024 * 1024;

export type MediaMetadataEditInput = Readonly<Record<string, string | number | string[] | null>>;

function normalizeMediaTagKey(rawKey: string): MediaMetadataKey {
  if (FORBIDDEN_TAG_CHARS.test(rawKey)) {
    throw new MetadataFieldError('Metadata field names cannot contain NUL or newline characters.');
  }
  const colon = rawKey.indexOf(':');
  let rawName = rawKey;
  if (colon >= 0) {
    const group = rawKey.slice(0, colon).trim().toLowerCase();
    if (!ALLOWED_GROUP_PREFIXES.has(group)) {
      throw new MetadataFieldError(
        `"${rawKey}" uses an unsupported metadata group for audio/video. Allowed keys: ${ALLOWED_MEDIA_METADATA_KEYS.join(', ')}.`
      );
    }
    rawName = rawKey.slice(colon + 1);
  }
  const lower = rawName.trim().toLowerCase();
  const canonical = lower === 'albumartist' ? 'album_artist' : lower;
  if (!ALLOWED_KEY_SET.has(canonical)) {
    throw new MetadataFieldError(
      `"${rawKey}" is not an allowed audio/video metadata field. Allowed keys: ${ALLOWED_MEDIA_METADATA_KEYS.join(', ')}.`
    );
  }
  return canonical as MediaMetadataKey;
}

export function normalizeMediaMetadataEdits(edits: MediaMetadataEditInput): Map<MediaMetadataKey, string | null> {
  const normalized = new Map<MediaMetadataKey, string | null>();
  for (const [rawKey, rawValue] of Object.entries(edits)) {
    const key = normalizeMediaTagKey(rawKey);
    if (rawValue === null) {
      normalized.set(key, null);
      continue;
    }
    if (Array.isArray(rawValue)) {
      throw new MetadataFieldError(`"${rawKey}" takes a single value, not an array.`);
    }
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
      throw new MetadataFieldError(`"${rawKey}" takes a text or numeric value, or null to remove it.`);
    }
    const text = String(rawValue);
    if (FORBIDDEN_TAG_CHARS.test(text)) {
      throw new MetadataFieldError(`"${rawKey}" cannot contain NUL, CR, or LF characters.`);
    }
    normalized.set(key, text);
  }
  return normalized;
}

function buildMetadataArgs(ext: MediaMetadataFormat, normalized: Map<MediaMetadataKey, string | null>): string[] {
  const args: string[] = [];
  const hasExplicitDate = normalized.has('date');
  for (const [key, value] of normalized) {
    // FFmpeg's MP4 muxer writes year into `©day` only via the `date` key; preserve explicit `date` if also given.
    const ffmpegKey = ext === 'mp4' && key === 'year' && !hasExplicitDate ? 'date' : key;
    args.push('-metadata', value === null ? `${ffmpegKey}=` : `${ffmpegKey}=${value}`);
  }
  return args;
}

/**
 * Rewrites MP4/MP3 container metadata without re-encoding audio or video streams (`-c copy -map 0`).
 */
export async function writeMediaMetadata(
  buf: Buffer,
  ext: MediaMetadataFormat,
  edits: MediaMetadataEditInput,
  access: PdfAccess = {}
): Promise<Buffer> {
  const normalized = normalizeMediaMetadataEdits(edits);
  access.signal?.throwIfAborted();

  const ffmpegBin = getFfmpegPath();
  if (!ffmpegBin) {
    throw new EngineUnavailableError('ffmpeg', 'FFmpeg is not installed or not in PATH.');
  }

  const sandboxDir = createWorkerSandboxDir('metadata-write');
  const maxOutputBytes = Math.max(FFMPEG_MIN_OUTPUT_BYTES, buf.length * 2 + 4 * 1024 * 1024);
  try {
    const inputPath = path.join(sandboxDir, `input.${ext}`);
    const outputPath = path.join(sandboxDir, `output.${ext}`);
    fs.writeFileSync(inputPath, buf, { mode: 0o600 });

    let inputArgs: string[];
    try {
      inputArgs = mediaInputArgs(openMediaInput(inputPath, ext));
    } catch (error) {
      if (error instanceof RefusedMediaInputError) {
        throw new MetadataWriteUnsupportedError(`The .${ext} container could not be read: ${error.message}`);
      }
      throw error;
    }

    const containerFlags =
      ext === 'mp4'
        ? ['-c', 'copy', '-map', '0', '-movflags', '+faststart']
        : ['-c', 'copy', '-map', '0', '-id3v2_version', '3'];
    const args = ['-y', ...inputArgs, ...containerFlags, ...buildMetadataArgs(ext, normalized), outputPath];

    try {
      await runFfmpeg(ffmpegBin, args, {
        cwd: sandboxDir,
        workDir: sandboxDir,
        timeoutMs: MEDIA_WRITE_TIMEOUT_MS,
        maxBuffer: FFMPEG_MAX_DIAGNOSTIC_BYTES,
        maxFileSize: maxOutputBytes,
        signal: access.signal,
      });
      const out = readSandboxResult(outputPath, maxOutputBytes);
      if (out.length === 0) {
        throw new MetadataWriteUnsupportedError(`The rewritten .${ext} output was empty.`);
      }
      return out;
    } catch (error) {
      if (access.signal?.aborted) throw access.signal.reason ?? error;
      rethrowSandboxUnavailable(error);
      if (error instanceof SandboxedTimeoutError) {
        throw new MetadataWriteUnsupportedError(`Writing .${ext} metadata exceeded the time limit.`);
      }
      if (error instanceof SandboxedBufferLimitError) {
        throw new MetadataWriteUnsupportedError(`Writing .${ext} metadata exceeded the output size limit.`);
      }
      if (error instanceof SandboxedProcessError) {
        throw new MetadataWriteUnsupportedError(`The .${ext} container could not be rewritten cleanly.`);
      }
      throw error;
    }
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}
