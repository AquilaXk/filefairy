import { FORMAT_REGISTRY } from '../registry';
import type { ConversionOptions, FormatDefinition } from '../types';

/**
 * Which route of the in-process converter takes a pair, in the order `convertFile` tries them: the archive engine first, then the
 * media engine. `engine-registry.ts` reads the same lists to say which engine a pair belongs to, so a route and its listing cannot differ.
 */

/** Targets the archive engine writes (and packs any file into). */
const ARCHIVE_ROUTE_TARGETS: ReadonlySet<string> = new Set(['zip', 'tar', 'gz', 'tgz', 'tar.gz', 'tar.bz2', 'tar.xz', 'tar.7z', '7z', 'rar', 'bz2', 'bz', 'tbz', 'tbz2']);

/** Archive sources of the engine beyond the registry's archive category. */
const ARCHIVE_ROUTE_SOURCES: ReadonlySet<string> = new Set([
  'ace', 'alz', 'arc', 'arj', 'bz', 'bz2', 'cab', 'cpio', 'deb', 'dmg', 'img', 'iso', 'jar', 'lha', 'lz', 'lzh', 'lzma', 'lzo', 'rpm',
  'rz', 'tar.7z', 'tar.bz', 'tar.bz2', 'tar.gz', 'tar.lzo', 'tar.xz', 'tar.z', 'taz', 'tbz', 'tbz2', 'tlz', 'tz', 'tzo', 'z',
]);

/** Whether the archive engine converts this pair: an archive source, a source it reads, or a target it writes. */
export function isArchiveRoutePair(sourceCategory: string | undefined, source: string, target: string): boolean {
  return sourceCategory === 'archive' || ARCHIVE_ROUTE_TARGETS.has(target) || ARCHIVE_ROUTE_SOURCES.has(source);
}

/**
 * Targets the media engine writes. That engine runs FFmpeg when the program is installed and is not disabled, so the pairs it converts
 * belong to the `ffmpeg` engine even where the worker reaches them through the in-process converter.
 */
export const MEDIA_ROUTE_TARGETS: ReadonlySet<string> = new Set([
  'mp3', 'wav', 'aac', 'flac', 'ogg', 'opus', 'wma', 'm4a', 'aiff', 'aif', 'ac3', 'amr', 'au', 'caf', 'dss', 'm4b', 'oga', 'voc',
  'weba', 'mp4', 'webm', 'mkv', 'avi', 'mov', '3gp', '3gpp', '3g2', 'flv', 'm2ts', 'm4v', 'mod', 'mpeg', 'mpg', 'mts', 'mxf',
  'ogv', 'rm', 'rmvb', 'swf', 'ts', 'vob', 'wmv', 'wtv', 'cavs', 'dv', 'dvr',
]);

/** Whether a source of this category and this target are the media engine's (before the option-driven targets of a video: thumbnails, packaging, subtitle extraction). */
export function isMediaRoutePair(sourceCategory: string | undefined, target: string): boolean {
  return sourceCategory === 'audio' || sourceCategory === 'video' || MEDIA_ROUTE_TARGETS.has(target);
}

/**
 * Targets the registry does not list for a video source but the native media engine produces when
 * the request carries the task option that selects them: thumbnails (`thumbnail`), streaming
 * packaging (`packaging`) and subtitle extraction (`subtitles.mode === 'extract'`).
 */
const THUMBNAIL_TARGETS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png']);
const PACKAGING_TARGETS: ReadonlySet<string> = new Set(['hls', 'dash']);
const SUBTITLE_EXTRACT_TARGETS: ReadonlySet<string> = new Set(['srt', 'vtt', 'ass']);
const VIDEO_CATEGORY = 'video';

const PACKAGING_TARGET_DEFS: Readonly<Record<string, FormatDefinition>> = {
  hls: { id: 'hls', name: 'HLS Package', extension: 'zip', mimeType: 'application/zip', description: 'HTTP Live Streaming adaptive bitrate archive', category: 'video', targetFormats: [], available: true },
  dash: { id: 'dash', name: 'DASH Package', extension: 'zip', mimeType: 'application/zip', description: 'MPEG-DASH adaptive bitrate archive', category: 'video', targetFormats: [], available: true },
};

function normalizeRouteFormat(format: string): string {
  return format.toLowerCase().replace(/^\./, '').trim();
}

/** Whether the request selects an option-driven media target the registry does not list. */
export function isTaskDrivenMediaTarget(src: string, tgt: string, options?: ConversionOptions): boolean {
  if (!options || FORMAT_REGISTRY[src]?.category !== VIDEO_CATEGORY) return false;
  if (THUMBNAIL_TARGETS.has(tgt)) return Boolean(options.thumbnail);
  if (PACKAGING_TARGETS.has(tgt)) return Boolean(options.packaging);
  if (SUBTITLE_EXTRACT_TARGETS.has(tgt)) return options.subtitles?.mode === 'extract';
  return false;
}

/** Synthetic FormatDefinition for task-driven streaming targets (`hls`, `dash`) absent from the static registry. */
export function resolveTaskDrivenTargetDef(targetFormat: string, options?: ConversionOptions): FormatDefinition | undefined {
  if (!options?.packaging) return undefined;
  const tgt = normalizeRouteFormat(targetFormat);
  return Object.hasOwn(PACKAGING_TARGET_DEFS, tgt) ? PACKAGING_TARGET_DEFS[tgt] : undefined;
}

/** Single owner for pair compatibility across HTTP routes, job graphs, and the conversion dispatcher. */
export function canConvertPair(sourceFormat: string, targetFormat: string, options: ConversionOptions = {}): boolean {
  const src = normalizeRouteFormat(sourceFormat);
  const tgt = normalizeRouteFormat(targetFormat);
  if (!src || !tgt) return false;
  const def = Object.hasOwn(FORMAT_REGISTRY, src) ? FORMAT_REGISTRY[src] : undefined;
  return Boolean(def && (def.targetFormats.includes(tgt) || isTaskDrivenMediaTarget(src, tgt, options)));
}
