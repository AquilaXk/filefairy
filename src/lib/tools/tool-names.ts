import type { PdfRedactOptions, PdfSignOptions } from '../pdf-postprocess-types';
import type { PdfCropOptions } from '../conversions/pdf-postprocess/crop';
import type { PdfNupOptions } from '../conversions/pdf-postprocess/nup';
import type { PdfPageNumberOptions } from '../conversions/pdf-postprocess/page-numbers';

// No imports beyond type-only declarations: OpenAPI, routes, and client components read these constants cleanly.

/**
 * The tools of the web application that work on several files or on the pages of one: each is one run, charged one
 * conversion, and runs the code of the job graph node of the same name (`merge`, `archive.create`, `archive.extract`,
 * `pdf.split-pages`, `pdf.rotate-pages`, `pdf.sign`, `pdf.redact`, `metadata.write`, `thumbnail`).
 */
export const WEB_TOOLS = [
  'merge',
  'archive-create',
  'archive-extract',
  'split',
  'rotate',
  'protect',
  'unlock',
  'watermark',
  'watermark-image',
  'watermark-video',
  'extract-pages',
  'delete-pages',
  'reorder-pages',
  'sign-pdf',
  'redact-pdf',
  'edit-metadata',
  'create-thumbnail',
  'media-package',
  'resize-image',
  'crop-image',
  'remove-exif',
  'trim-video',
  'trim-audio',
  'extract-audio',
  'page-numbers',
  'repair-pdf',
  'linearize-pdf',
  'flatten-pdf',
  'verify-pdf-signature',
  'crop-pdf',
  'nup-pdf',
] as const;
export type WebTool = (typeof WEB_TOOLS)[number];

/** Retained empty compatibility tuple after promoting all backend PDF operations into `WEB_TOOLS`. */
export const BACKEND_PDF_TOOLS = [] as const;
export type BackendPdfTool = (typeof BACKEND_PDF_TOOLS)[number];

export const ALL_API_TOOLS = [...WEB_TOOLS, ...BACKEND_PDF_TOOLS] as const;
export type ApiTool = WebTool | BackendPdfTool;

/** True for the PDF, image, and video watermark web tools that share watermark options and image attachments. */
export function isWatermarkTool(tool: ApiTool): boolean {
  return tool === 'watermark' || tool === 'watermark-image' || tool === 'watermark-video';
}

/** The fewest files a merge takes: with one there is nothing to join. */
export const MIN_MERGE_FILES = 2;

/** The most files one merge or one archive takes. */
export const MAX_TOOL_FILES = 50;
/** The most entries an unpacked archive lists. */
export const MAX_EXTRACTED_ENTRIES = 1000;
/** The most bytes an unpacked archive lists: the listing travels as base64 in JSON, about four times this in memory. */
export const MAX_EXTRACTED_BYTES = 32 * 1024 * 1024;
/** The most bytes the file a tool answers may hold. */
export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024 * 1024;
/** The longest `options` field a standard tool run takes. */
export const MAX_TOOL_OPTIONS_CHARS = 8 * 1024;
/** The longest `options` field allowed when embedding watermark images or signing certificates. */
export const MAX_TOOL_ATTACHMENT_OPTIONS_CHARS = 8 * 1024 * 1024;

export type MetadataEditScalar = string | string[] | number | null;
export type MetadataEditsMap = Record<string, MetadataEditScalar>;

export type CropPosition =
  | 'center'
  | 'north'
  | 'northeast'
  | 'east'
  | 'southeast'
  | 'south'
  | 'southwest'
  | 'west'
  | 'northwest'
  | 'entropy'
  | 'attention';

/** The tool's own options, as the `options` field of a request carries them. */
export interface WebToolOptions {
  /** Archive create: the format of the archive. */
  format?: string;
  /** Archive create: compression level (1..9). */
  compressionLevel?: number;
  /** Archive extract: optional entry paths or glob patterns to selectively extract. */
  entries?: string[];
  split?: { ranges?: string; everyNPages?: number };
  rotate?: {
    rotation?: 90 | 180 | 270;
    pages?: string;
    rotations?: Array<{ rotation?: 90 | 180 | 270; angle?: 90 | 180 | 270; pages?: string }>;
  };
  protect?: {
    userPassword?: string;
    ownerPassword?: string;
    keyLength?: 128 | 256;
    permissions?: {
      print?: 'none' | 'low' | 'full';
      modify?: 'none' | 'assembly' | 'annotate' | 'form' | 'all';
      extract?: boolean;
      annotate?: boolean;
    };
  };
  unlock?: { password?: string; confirmEditRights?: boolean };
  watermark?: {
    type?: 'text' | 'image';
    text?: string;
    fontSize?: number;
    fontColor?: string;
    fontFamily?: string;
    image?: string;
    imageType?: 'png' | 'jpeg';
    scale?: number;
    opacity?: number;
    rotation?: number;
    position?:
      | 'tile'
      | 'top-left'
      | 'top-center'
      | 'top-right'
      | 'center-left'
      | 'center'
      | 'center-right'
      | 'bottom-left'
      | 'bottom-center'
      | 'bottom-right';
    layer?: 'over' | 'under';
    pages?: string;
    password?: string;
    confirmEditRights?: boolean;
  };
  extractPages?: { pages?: string; password?: string; confirmEditRights?: boolean };
  deletePages?: { pages?: string; password?: string; confirmEditRights?: boolean };
  reorder?: { order?: string; password?: string; confirmEditRights?: boolean };
  sign?: PdfSignOptions & { password?: string; confirmEditRights?: boolean };
  redact?: PdfRedactOptions & { password?: string; confirmEditRights?: boolean };
  metadata?: { set?: MetadataEditsMap; password?: string; confirmEditRights?: boolean };
  packaging?: {
    format?: 'hls' | 'dash';
    segmentSeconds?: number;
    segmentType?: 'ts' | 'fmp4';
    videoCodec?: 'h264' | 'hevc' | 'vp9' | 'av1';
    audioCodec?: 'aac' | 'opus';
  };
  thumbnail?: {
    format?: 'png' | 'jpg' | 'webp';
    width?: number;
    height?: number;
    fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
    page?: number;
    at?: string;
  };
  resize?: {
    width?: number;
    height?: number;
    fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
  };
  crop?: { width?: number; height?: number; left?: number; top?: number; position?: CropPosition };
  trim?: { start?: string | number; end?: string | number };
  extractAudio?: { format?: 'aac' | 'aiff' | 'flac' | 'm4a' | 'mp3' | 'ogg' | 'opus' | 'wav' | 'wma' };
  pageNumbers?: PdfPageNumberOptions & { password?: string; confirmEditRights?: boolean };
  cropPdf?: PdfCropOptions & { password?: string; confirmEditRights?: boolean };
  nup?: PdfNupOptions & { password?: string; confirmEditRights?: boolean };
  password?: string;
  confirmEditRights?: boolean;
  pages?: string;
}

/** The options a tool runs with until the person changes them: ZIP, every page for a split, a quarter turn for a rotation. */
export function defaultToolOptions(tool: WebTool): WebToolOptions {
  if (tool === 'archive-create') return { format: 'zip' };
  if (tool === 'rotate') return { rotate: { rotation: 90 } };
  if (tool === 'create-thumbnail') return { thumbnail: { format: 'png', width: 320, height: 320, fit: 'inside' } };
  if (tool === 'redact-pdf') return { redact: { preset: 'pii', stripMetadata: true } };
  if (tool === 'media-package') return { packaging: { format: 'hls', segmentSeconds: 6, segmentType: 'ts' } };
  if (tool === 'resize-image') return { resize: { width: 1280, fit: 'inside' } };
  if (tool === 'crop-image') return { crop: { width: 512, height: 512 } };
  if (tool === 'trim-video' || tool === 'trim-audio') return { trim: { start: '00:00:00' } };
  if (tool === 'extract-audio') return { extractAudio: { format: 'mp3' } };
  if (tool === 'page-numbers') {
    return {
      pageNumbers: {
        position: 'bottom-center',
        format: '{n} / {total}',
        startNumber: 1,
        fontSize: 11,
        margin: 24,
        color: PDF_TOOL_DEFAULT_COLORS.pageNumbersText,
      },
    };
  }
  if (tool === 'crop-pdf') return { cropPdf: { top: 36, right: 36, bottom: 36, left: 36 } };
  if (tool === 'nup-pdf') {
    return { nup: { pagesPerSheet: 2, orientation: 'auto', pageSize: 'a4', margin: 18, border: false } };
  }
  return {};
}

/** Default PDF document color option values (document output ink/fill colors, distinct from UI theme tokens). */
export const PDF_TOOL_DEFAULT_COLORS = {
  signStampBorder: '#475569',
  signStampBackground: '#f8fafc',
  redactFill: '#000000',
  watermarkText: '#808080',
  pageNumbersText: '#333333',
} as const;

/** The tools that have options to choose. */
export const TOOLS_WITH_OPTIONS: ReadonlySet<WebTool> = new Set<WebTool>([
  'archive-create',
  'archive-extract',
  'create-thumbnail',
  'crop-image',
  'crop-pdf',
  'delete-pages',
  'edit-metadata',
  'extract-audio',
  'extract-pages',
  'flatten-pdf',
  'linearize-pdf',
  'media-package',
  'nup-pdf',
  'page-numbers',
  'protect',
  'redact-pdf',
  'reorder-pages',
  'repair-pdf',
  'resize-image',
  'rotate',
  'sign-pdf',
  'split',
  'trim-audio',
  'trim-video',
  'unlock',
  'watermark',
  'watermark-image',
  'watermark-video',
]);
