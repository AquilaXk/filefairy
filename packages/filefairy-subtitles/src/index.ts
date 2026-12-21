import {
  SUBTITLE_FORMATS as _SUBTITLE_FORMATS,
  countSubtitleCues as _countSubtitleCues,
  hasNonTextControl as _hasNonTextControl,
  hasSubtitleHeader as _hasSubtitleHeader,
  isSubtitleFormat as _isSubtitleFormat,
  isSubtitleHead as _isSubtitleHead,
  subtitleTextOfBytes as _subtitleTextOfBytes,
} from '../../../src/lib/subtitle-structure';
import { SUBTITLE_DEFINITIONS as _SUBTITLE_DEFINITIONS } from '../../../src/lib/registry-subtitles';

/** The five text subtitle formats recognized by FileFairy. */
export type SubtitleFormat = 'srt' | 'vtt' | 'ass' | 'ssa' | 'sub';

/** Metadata describing one subtitle format in the FileFairy registry. */
export interface SubtitleFormatDefinition {
  readonly id: string;
  readonly name: string;
  readonly extension: string;
  readonly mimeType: string;
  readonly category: string;
  readonly description: string;
  readonly targetFormats: readonly string[];
}

/** Ordered list of supported subtitle format identifiers. */
export const SUBTITLE_FORMATS: readonly SubtitleFormat[] = _SUBTITLE_FORMATS;

/** Registry definitions for SRT, WebVTT, ASS, SSA, and MicroDVD. */
export const SUBTITLE_DEFINITIONS: Readonly<Record<SubtitleFormat, SubtitleFormatDefinition>> = {
  srt: _SUBTITLE_DEFINITIONS.srt,
  vtt: _SUBTITLE_DEFINITIONS.vtt,
  ass: _SUBTITLE_DEFINITIONS.ass,
  ssa: _SUBTITLE_DEFINITIONS.ssa,
  sub: _SUBTITLE_DEFINITIONS.sub,
};

/** Type guard returning true when `format` is one of the five supported subtitle format identifiers. */
export const isSubtitleFormat: (format: string) => format is SubtitleFormat = _isSubtitleFormat;

/**
 * Decodes the leading bytes of a subtitle file for structure inspection:
 * honours UTF-16LE/UTF-16BE BOMs and strips a leading UTF-8 BOM.
 */
export const subtitleTextOfBytes: (bytes: Uint8Array) => string = _subtitleTextOfBytes;

/** Returns true when `text` contains binary C0/DEL control characters that plain subtitle text never holds. */
export const hasNonTextControl: (text: string) => boolean = _hasNonTextControl;

/** Counts cues in `text` for the given subtitle `format` (returns 0 if `text` belongs to another format). */
export const countSubtitleCues: (format: SubtitleFormat, text: string) => number = _countSubtitleCues;

/** Returns true when `text` begins with (or, for SubRip, contains) the structural header of `format`. */
export const hasSubtitleHeader: (format: SubtitleFormat, text: string) => boolean = _hasSubtitleHeader;

/** Returns true when `bytes` are text (no binary control codes) and match the header of `format`. */
export const isSubtitleHead: (format: SubtitleFormat, bytes: Uint8Array) => boolean = _isSubtitleHead;
