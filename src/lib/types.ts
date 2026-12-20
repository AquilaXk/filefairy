import type { PIPELINE_OPERATIONS } from './api/contracts/enums';
import type { WatchedSourcePollResult } from './watched-sources/types';
import type { VectorizeOptions } from './conversions/raster-vectorize-options';
import type {
  AspectRatioOptions, AudioEncodingOptions, MediaPackagingOptions, MediaTrimOptions, SubtitleOptions, ThumbnailOptions, VideoEncodingOptions,
} from './media-options';

export type {
  AspectRatioOptions, AudioCodec, AudioDither, AudioEncodingOptions, AudioResampler, LoudnessOptions, LoudnessPreset, MediaLadderRung,
  MediaPackagingFormat, MediaPackagingOptions, MediaPackagingSegmentType, MediaTrimBoundary, MediaTrimOptions, SubtitleFormat, SubtitleMode,
  SubtitleOptions, ThumbnailOptions, VideoCropOptions, VideoEncodingOptions, VideoRateControl, VideoRateControlCbr, VideoRateControlCrf,
  VideoRateControlVbr, VideoScaleOptions,
} from './media-options';
export type { WebsiteCaptureOptions, WebsiteCapturePdfOptions } from './capture-options';
import type { WebsiteCaptureOptions } from './capture-options';
import type { PdfProtectOptions, PdfRedactOptions, PdfSignOptions } from './pdf-postprocess-types';
import type {
  ArchiveCollisionPolicy,
  PdfAOptions,
  PdfOptimizeOptions,
  PdfReorderOptions,
  PdfRotateOptions,
  PdfSplitOptions,
  PdfWatermarkOptions,
} from './conversion-errors';

export type FormatCategory =
  | 'image'
  | 'document'
  | 'data'
  | 'spreadsheet'
  | 'presentation'
  | 'archive'
  | 'audio'
  | 'video'
  | 'subtitle'
  | 'ebook'
  | 'font'
  | 'cad'
  | 'vector';

export interface FormatOptionsSchema {
  quality?: boolean;
  fit?: boolean;
  stripMetadata?: boolean;
  background?: boolean;
  dpi?: boolean;
  imageDpi?: boolean;
  jpegQuality?: boolean;
  layout?: boolean;
  orientation?: boolean;
  delimiter?: boolean;
  hasHeaders?: boolean;
  sheetIndex?: boolean;
  compressionLevel?: boolean;
  archiveCoder?: boolean;
  splitVolumeBytes?: boolean;
  zstdDict?: boolean;
  solid?: boolean;
  // Media options
  audioBitrate?: boolean;
  audioChannels?: boolean;
  audioSampleRate?: boolean;
  audioVolume?: boolean;
  videoResolution?: boolean;
  videoFps?: boolean;
  videoCodec?: boolean;
  duration?: boolean;
  // Document & Office options
  pages?: boolean;
  password?: boolean;
  preserveTables?: boolean;
  ocrEnabled?: boolean;
  ocrLanguage?: boolean;
  ocrMode?: boolean;
  margin?: boolean;
  // Color quantization options
  colorDepth?: boolean;
  colors?: boolean;
  palette?: boolean;
  dither?: boolean;
  allowEmbeddedPreview?: boolean;
  // RAW & HDR pipeline options
  outputDepth?: boolean;
  gainMap?: boolean;
  demosaicMethod?: boolean;
  targetColorSpace?: boolean;
  highlightReconstruction?: boolean;
}

export type ResourceClass = 'light' | 'cpu' | 'memory' | 'gpu';

export interface FormatDefinition {
  id: string;
  name: string;
  extension: string;
  mimeType: string;
  category: FormatCategory;
  description: string;
  targetFormats: string[];
  optionsSchema?: FormatOptionsSchema;
  available?: boolean;
  resourceClass?: ResourceClass;
}

export interface ConversionOptions {
  // Image options
  quality?: number;
  optimizePng?: boolean;
  width?: number;
  height?: number;
  fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
  /** Resampling kernel of a resize; downscales of 2x or more also run in linear light. Defaults to lanczos3. */
  kernel?: 'lanczos3' | 'lanczos2' | 'mitchell' | 'cubic' | 'nearest' | 'mks2021';
  stripMetadata?: boolean;
  /** `#rgb` or `#rrggbb`: fills flattened transparency and `fit: 'contain'` bars. Defaults to white for targets without alpha. */
  background?: string;
  dpi?: number;
  /** pdf -> txt: keep physical layout so table rows stay on one line (default: reading order). */
  layout?: boolean;
  colorDepth?: number;
  colors?: number;
  palette?: boolean;
  dither?: boolean;
  quantizer?: string;
  ditherMethod?: string;
  useWebGpu?: boolean;
  gpuAcceleration?: boolean;
  falseColorSuppression?: boolean | number;
  allowEmbeddedPreview?: boolean;
  // RAW & HDR pipeline options
  demosaicMethod?: 'amaze' | 'rcd' | 'ahd';
  kelvin?: number;
  tint?: number;
  highlightReconstruction?: boolean | 'clip' | 'blend' | 'reconstruct';
  targetColorSpace?: 'sRGB' | 'display-p3' | 'rec2020' | 'linear';
  outputDepth?: 8 | 16 | 32;
  gainMap?: boolean;
  /** TIFF target: `deflate` (default, lossless), `lzw`, `none` or `jpeg` (lossy, only when asked for). */
  tiffCompression?: 'deflate' | 'lzw' | 'none' | 'jpeg';
  /**
   * HDR to SDR rendering of EXR and PQ/HLG tagged pictures and of HDR video: `bt2390` (default, ITU-R BT.2390 EETF), `clip` (hard clip at SDR white) or `none` (keep HDR where the target can carry it).
   */
  toneMap?: 'none' | 'clip' | 'bt2390';
  // CAD options
  outputUnit?: 'mm' | 'cm' | 'm' | 'in';
  autocadVersion?: import('./conversions/cad-release-options').AutocadVersion;
  /** DWF: convert every sheet (layout) of the file and not only the first one in plot order (the reference's `all_layouts`). */
  allLayouts?: boolean;
  /** Raster to SVG: the tracer's preset, fitting mode and filters (src/lib/conversions/raster-vectorize-options.ts). */
  vectorize?: VectorizeOptions;
  // Document & PDF options
  page?: number;
  pages?: string;
  multiPageOutput?: 'zip' | 'first';
  pageCount?: number;
  password?: string;
  /** PDF editing (watermark, merge, unlock, page operations, optimize): only `true` states that they may edit the document, which lifts the owner restrictions of a PDF that opens without a password or with its user password. */
  confirmEditRights?: boolean;
  /** Merge: the open password of each input, by position (`null` for an input that has none). */
  passwords?: Array<string | null>;
  orientation?: 'portrait' | 'landscape';
  preserveTables?: boolean;
  /** BCP 47 language of the document content, written to the language metadata of targets that carry it (EPUB). */
  language?: string;
  ocrEnabled?: boolean;
  ocrLanguage?:
    | 'auto'
    | 'en'
    | 'eng'
    | 'ko'
    | 'kor'
    | 'de'
    | 'deu'
    | 'fr'
    | 'fra'
    | 'es'
    | 'spa'
    | 'ja'
    | 'jpn'
    | 'jpn_vert'
    | 'ja_vert'
    | 'zh'
    | 'chi_sim'
    | 'chi_sim_vert'
    | 'zh_vert'
    | 'zh_sim_vert'
    | 'chi_tra'
    | 'zh_tra'
    | 'chi_tra_vert'
    | 'zh_tra_vert'
    | string;
  ocrMode?: 'skip_text' | 'skip-text' | 'force' | 'redo';
  ocrDensityThreshold?: number;
  /**
   * Find a page's orientation and script when it reads badly, and read it again turned (and in the
   * script's language when `ocrLanguage` is `auto`). Left out it is done when the detection data is
   * installed and skipped, with the skip recorded, when it is not; `true` demands it and answers 503
   * when the data is missing; `false` never looks.
   */
  ocrDetectOrientation?: boolean;
  /** Level skewed pages of a searchable PDF (`ocrmypdf --deskew`, policy entry 371); off by default, the page is then as scanned. */
  ocrDeskew?: boolean;
  /**
   * Also return the OCR engine's own hOCR or ALTO of each recognized PDF page in the result metadata
   * (`metadata.ocrEngineMarkup`). For verification and debugging; it needs the tesseract command line.
   */
  ocrEngineMarkup?: 'hocr' | 'alto';
  clientEdgeMode?: boolean;
  margin?: 'normal' | 'narrow' | 'wide';
  validateMagicBytes?: boolean;
  // Data & Spreadsheet options
  delimiter?: string;
  /** WHATWG encoding label of delimited-text input; detected from BOM, NUL pattern and content when omitted. */
  encoding?: string;
  /** Prefix CSV/TSV output with a UTF-8 BOM; defaults to true for CSV and false for TSV. */
  bom?: boolean;
  /** Neutralize CSV/TSV cells that a spreadsheet would evaluate as formulas; defaults to true. */
  escapeFormulas?: boolean;
  hasHeaders?: boolean;
  sheetMode?: 'merged' | 'split' | 'index';
  sheetIndex?: number;
  range?: 'used' | 'printArea';
  lineEnding?: 'lf' | 'crlf';
  recalculate?: boolean;
  // Archive options
  compressionLevel?: number;
  archiveCoder?: 'lzma' | 'lzma2' | 'deflate' | 'copy';
  splitVolumeBytes?: number;
  zstdDict?: boolean | 'data' | 'office';
  archiveParts?: { filename: string; buffer: Buffer }[];
  useNative7z?: boolean;
  solid?: boolean;
  collisionPolicy?: ArchiveCollisionPolicy;
  entries?: string[];
  /**
   * Opt in to extracting archives that contain symbolic or hard links by leaving those entries out.
   * Without it such archives are rejected. Skipped names are reported in `ConversionResult.skippedLinks`.
   */
  skipLinks?: boolean;
  repair?: boolean;
  /**
   * HTML to PDF: refuse a document with an image that cannot be loaded (400). By default the public http and https
   * images of a page are fetched and embedded, and one that cannot be loaded is left out and reported in
   * `ConversionResult.metadata.warnings`.
   */
  requireResources?: boolean;
  // Audio options
  audio?: AudioEncodingOptions;
  audioBitrate?: '64k' | '96k' | '128k' | '192k' | '256k' | '320k';
  audioChannels?: 'mono' | 'stereo' | '5.1' | '7.1';
  audioSampleRate?: 16000 | 22050 | 32000 | 44100 | 48000;
  audioVolume?: number; // 0 - 200 (percentage)
  // Video options
  video?: VideoEncodingOptions;
  trim?: MediaTrimOptions;
  subtitles?: SubtitleOptions;
  thumbnail?: ThumbnailOptions;
  packaging?: MediaPackagingOptions;
  videoResolution?: 'original' | '4k' | '1080p' | '720p' | '480p' | '360p';
  videoFps?: 24 | 30 | 60;
  videoCodec?: 'h264' | 'hevc' | 'vp9' | 'av1';
  videoBitrate?: number;
  /** Longest output in seconds (an output-side limit): more than 0 and at most the input's duration. */
  duration?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  useFfmpeg?: boolean;
  /** Place the moov box before the media data of mp4, mov and m4a output (default true there); true elsewhere is an error. */
  fastStart?: boolean;
  /**
   * Display aspect ratio as "W:H" (set without touching the pixels), or an object that also reshapes the picture:
   * `pad` adds black bars, `crop` removes picture, both to the ratio with even sizes.
   */
  aspectRatio?: string | AspectRatioOptions;
  disableHwaccel?: boolean;
  /** Server code and tests only (the options schema refuses it): convert in-process, as a host without FFmpeg does. */
  disableNativeEngine?: boolean;
  /**
   * The engine that converts: one the pair lists (`GET /api/formats?source=..&target=..`), such as `libreoffice`, `poppler`, `ffmpeg`,
   * `7zip` or `easyconvert` (the in-process converter). Left out, the pair's default engine runs and may fall back to the
   * in-process converter; a named engine never falls back. Another engine is refused with `engine_not_offered`.
   */
  engine?: string;
  /** The version of `engine` the request expects. One version of each engine is installed; any other is refused with `engine_version_unavailable`. */
  engineVersion?: string;
  // Office & PDF export options
  pdfStandard?: 'pdfa' | 'pdfa-1b' | 'pdfa-2b' | 'pdfa-3b';
  pdfVersion?: string;
  libreOfficeFilter?: string;
  losslessImageCompression?: boolean;
  /** Office to PDF: downsample embedded images to this resolution (72-1200). Default: keep them. */
  imageDpi?: number;
  /** Office to PDF: re-encode embedded JPEGs at this quality (1-100). Default: keep the stream. */
  jpegQuality?: number;
  watermark?: PdfWatermarkOptions;
  protect?: PdfProtectOptions;
  sign?: PdfSignOptions;
  redact?: PdfRedactOptions;
  /** `capture.website` node: how the page is loaded and drawn. */
  capture?: WebsiteCaptureOptions;
  /** `metadata.write` node: the fields to write, by their ExifTool names; a field set to null is removed. */
  metadata?: { set: Record<string, string | number | string[] | null> };
  pdfa?: PdfAOptions;
  /** `pdf.split-pages` node: how the document is cut into parts. */
  split?: PdfSplitOptions;
  /** `pdf.rotate-pages` node: which pages turn, and by how much. */
  rotate?: PdfRotateOptions;
  /** `pdf.reorder-pages` node: the new page order. */
  reorder?: PdfReorderOptions;
  /** `optimize` node on a PDF: the compression profile. */
  optimize?: PdfOptimizeOptions;
}

export type { QueueItemStatus, ConversionQueueItem } from './queue-item-types';

/** What a stream a conversion left out was. `chapters` is the chapter list, which has no stream index. */
export type DroppedStreamKind = 'video' | 'audio' | 'subtitle' | 'attachment' | 'data' | 'attached_picture' | 'chapters';

/**
 * Why a stream was left out:
 * - `container_unsupported`: the target container cannot carry it (subtitles in avi, attachments outside mkv).
 * - `stream_type_unsupported`: no conversion to a video container carries this kind of stream (data, cover art).
 * - `additional_video_track`: a video container output holds one video track; only the first was kept.
 * - `undecodable`: no packet of an audio stream can be decoded, so the video was converted without it.
 */
export type DroppedStreamReason = 'container_unsupported' | 'stream_type_unsupported' | 'additional_video_track' | 'undecodable';

/** A stream of the input that the output does not contain. The conversion itself succeeded. */
export interface DroppedStream {
  /** Absolute stream index in the input; absent for the chapter list. */
  index?: number;
  kind: DroppedStreamKind;
  codec?: string;
  language?: string;
  title?: string;
  reason: DroppedStreamReason;
}

export interface ConversionResult {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  size: number;
  ocrExtractedText?: string;
  /** The request asked for OCR, but every page already had text (skip_text), so the input was returned unchanged. */
  ocrSkipped?: boolean;
  ocrConfidence?: number | null;
  isEmbeddedPreview?: boolean;
  parts?: { filename: string; buffer: Buffer }[];
  /** Frames (animated GIF/WebP/APNG) or pages (multi-page TIFF/HEIF) the source image holds; set only when more than one. */
  sourceFrameCount?: number;
  /** 1-based frame or page a still output was taken from: frame 1 by default, or the requested `page`. */
  frameUsed?: number;
  /** Link entries left out of an extraction because `skipLinks` was set. */
  skippedLinks?: string[];
  /** Public id of the engine that converted (`libreoffice`, `ffmpeg`, `easyconvert`, ...), set by the dispatcher. */
  engine?: string;
  /** Version of that engine as installed; absent when the program prints none. */
  engineVersion?: string;
  /**
   * Engine and post-processing facts about the result, such as the PDF/A verdict. A media conversion lists the
   * input streams the output lacks as `droppedStreams` (see DroppedStream). `warnings` lists, one line each,
   * what a document conversion left out, such as an external image of an HTML page.
   */
  metadata?: Record<string, unknown>;
}

// S3 Chunked Upload Types
export interface MultipartUploadInit {
  uploadId: string;
  key: string;
  partSize: number;
  totalParts: number;
  expiresAt: number;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
  size: number;
}

export interface MultipartUploadComplete {
  location: string;
  key: string;
  size: number;
  etag: string;
}

// BullMQ / Distributed Job Queue Types
export type JobStatus =
  | 'waiting'
  | 'active'
  | 'completed'
  | 'failed'
  | 'delayed'
  | 'cancelled';

export type JobState = JobStatus;

export interface PipelineTask {
  name: string;
  operation: (typeof PIPELINE_OPERATIONS)[number];
  targetFormat?: string;
  options?: ConversionOptions;
  credentialRef?: string;
  remotePath?: string;
  url?: string;
}

import type { TaskNode, JobGraph, TaskDependency, GraphFailurePolicy } from './jobs/graph';
import type { GraphNode, NodeId } from './queue/graph/types';
import type { QueuedToolJobPayload } from './tools/queued-tool-types';
import type { QueuedCaptureJobPayload } from './capture-options';
export type { TaskNode, JobGraph, TaskDependency, GraphFailurePolicy, GraphNode, NodeId, QueuedToolJobPayload, QueuedCaptureJobPayload };

export interface QueuedArchiveInspectPayload { storageKey: string; filename?: string; cleanupUploadKeys?: string[]; options?: { password?: string }; }
export interface QueuedMetadataInspectPayload { storageKey: string; filename: string; cleanupUploadKeys?: string[]; }
export interface QueuedWatchedSourcePollPayload { watchedSourceId: string; }
export type QueuedWatchedSourcePollOutcome =
  | { kind: 'ok'; result: WatchedSourcePollResult | null }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'failed' };

export interface ConversionJobData {
  jobId: string;
  originalFilename: string;
  sourceFormat: string;
  targetFormat: string;
  fileSize: number;
  storageKey?: string;
  inputBufferBase64?: string;
  options: ConversionOptions;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookKeyId?: string; // the API key whose webhook this job inherited, so its rotated secrets sign the delivery
  /** The API key that submitted the job, recorded on its charge for auditing. */
  apiKeyId?: string;
  /** The request id of the submission, recorded on its charge for auditing. */
  requestId?: string;
  userId?: string;
  tag?: string;
  reservationId?: string;
  tasks?: PipelineTask[];
  graph?: JobGraph;
  graphId?: string;
  graphNodeId?: NodeId;
  graphNode?: GraphNode | TaskNode;
  inputArtifacts?: string[];
  resourceClass?: ResourceClass;
  toolJob?: QueuedToolJobPayload;
  archiveInspect?: QueuedArchiveInspectPayload;
  metadataInspect?: QueuedMetadataInspectPayload;
  watchedSourcePoll?: QueuedWatchedSourcePollPayload;
  captureJob?: QueuedCaptureJobPayload;
  transientSyncWait?: boolean;
  /**
   * Optional server-generated key prefix (`conversions/<userId>/<stamp>_`) for `transientSyncWait`
   * jobs whose output is written directly to its final retained download key by the worker.
   */
  retainedOutputKeyPrefix?: string;
  /** Base filename stem paired with `retainedOutputKeyPrefix`. */
  retainedOutputBaseName?: string;
  /** Default output extension paired with `retainedOutputKeyPrefix` (multi-page ZIP overrides to `zip`). */
  retainedOutputExtension?: string;
  sandbox?: boolean;
  sandboxDerivedArtifacts?: string[];
}

export interface ConversionJobResult {
  jobId: string;
  status: 'completed' | 'failed';
  resultKey: string;
  downloadUrl: string;
  filename: string;
  mimeType: string;
  size: number;
  durationMs: number;
  ocrExtracted?: boolean;
  sourceFrameCount?: number;
  frameUsed?: number;
  /** Engine that produced the output (for example `native-ffmpeg` or `internal-fallback`). */
  engineUsed?: string;
  /** Public id of the engine that converted (`libreoffice`, `ffmpeg`, `easyconvert`, ...), as the formats API lists it. */
  engine?: string;
  /** Version of that engine as installed; absent when the program did not report one. */
  engineVersion?: string;
  /** Public, redacted reason a fallback happened; absent when the first-choice engine ran. */
  fallbackReason?: string;
  /** Input streams the output lacks because the target cannot carry them; absent when nothing was left out. */
  droppedStreams?: DroppedStream[];
  /** What the conversion left out of the document, one line each (an HTML image that is not embedded); absent when nothing was. */
  warnings?: string[];
  /** One entry per artifact an optimize node handled: whether its optimiser made it smaller, and both sizes. */
  optimizations?: Array<{ key: string; optimized: boolean; inputBytes: number; outputBytes: number }>;
  toolResult?: unknown;
  archiveInspection?: unknown;
  metadataReport?: unknown;
  watchedSourcePoll?: QueuedWatchedSourcePollOutcome;
}

export * from './conversion-errors';

export interface HocrExportOptions { documentTitle?: string; filename?: string; pretty?: boolean }
export interface AltoExportOptions { filename?: string; pretty?: boolean; measurementUnit?: string }

export interface OcrPageDecision {
  pageNumber: number;
  skipped: boolean;
  reason: 'has_text' | 'forced' | 'no_text';
  textDensity: number;
  wordCount: number;
}

export interface PdfPageAnalysis {
  pageNumber: number;
  width: number;
  height: number;
  charCount: number;
  wordCount: number;
  hasTextLayer: boolean;
  text: string;
}

