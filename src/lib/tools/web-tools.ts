import path from 'node:path';
import {
  reorderPdfPages,
  rotatePdfPages,
  splitPdfPages,
} from '../conversions';
import { IMAGE_WATERMARK_FORMATS } from '../conversions/image-watermark';
import { VIDEO_WATERMARK_FORMATS } from '../conversions/video-watermark';
import { ARCHIVE_SECURITY_LIMITS } from '../conversions/archive';
import type { ArchiveExtractionLimits } from '../conversions/archive-extraction-safety';
import { mergePdfBuffers } from '../jobs';
import { METADATA_WRITE_FORMATS } from '../jobs/graph-operations';
import { sanitizeNodeOutputFilename } from '../queue/graph/node-jobs';
import { SINGLE_REQUEST_FILE_MAX_BYTES } from '../plan-limits';
import { getFormatByExtension } from '../registry';
import { MAX_PASSWORD_LENGTH } from '../api/contracts/pdf-operation-schemas';
import { assertNotSpoofedFile } from '../security/file-guard';
import {
  isWatermarkTool,
  MAX_EXTRACTED_BYTES,
  MAX_EXTRACTED_ENTRIES,
  MAX_TOOL_ATTACHMENT_OPTIONS_CHARS,
  MAX_TOOL_FILES,
  MAX_TOOL_OPTIONS_CHARS,
  MAX_TOOL_OUTPUT_BYTES,
  MIN_MERGE_FILES,
  type ApiTool,
  type WebToolOptions,
} from './tool-names';
import {
  archiveCreateOptionsOf,
  archiveExtractOptionsOf,
  createThumbnailOptionsOf,
  cropImageOptionsOf,
  cropPdfOptionsOf,
  editMetadataOptionsOf,
  EXTRACT_AUDIO_INPUT_EXTENSIONS,
  extractAudioOptionsOf,
  IMAGE_UTILITY_EXTENSIONS,
  MEDIA_PACKAGE_INPUT_EXTENSIONS,
  mediaPackageOptionsOf,
  nupPdfOptionsOf,
  pageNumbersOptionsOf,
  parseWatermarkImageFields,
  redactPdfOptionsOf,
  REMOVE_EXIF_EXTENSIONS,
  removeExifOptionsOf,
  reorderPagesOptionsOf,
  resizeImageOptionsOf,
  runArchiveCreateTool,
  runArchiveExtractTool,
  runCreateThumbnailTool,
  runCropImageTool,
  runCropPdfTool,
  runEditMetadataTool,
  runExtractAudioTool,
  runFlattenPdfTool,
  runImageWatermarkTool,
  runLinearizePdfTool,
  runMediaPackageTool,
  runNupPdfTool,
  runPageNumbersTool,
  runRedactPdfTool,
  runRemoveExifTool,
  runRepairPdfTool,
  runResizeImageTool,
  runSignPdfTool,
  runTrimMediaTool,
  runVerifyPdfSignatureTool,
  runVideoWatermarkTool,
  signPdfOptionsOf,
  TRIM_AUDIO_EXTENSIONS,
  TRIM_VIDEO_EXTENSIONS,
  trimMediaOptionsOf,
} from './web-tool-ops';
import type { ConversionRefusalCode } from '../refusal-codes';
import {
  ConversionFailedError,
  UnsupportedOptionError,
  type PdfProtectOptions,
  type PdfReorderOptions,
  type PdfRotateOptions,
  type PdfRotationDegrees,
  type PdfWatermarkOptions,
} from '../types';
import { protectPdf } from '../conversions/pdf-postprocess/protect';
import { unlockPdf } from '../conversions/pdf-postprocess/unlock';
import { applyPdfWatermark } from '../conversions/pdf-postprocess/watermark';
import { deletePdfPages, extractPdfPages } from '../conversions/pdf-postprocess/page-ops';

export const WEB_TOOL_REFUSAL_CODES = [
  'file_required',
  'empty_file',
  'too_few_files',
  'too_many_files',
  'input_over_limit',
  'unsupported_input',
  'invalid_options',
  'spoofed_file',
] as const;

/** The refusals of a tool run that no engine error names; a code is the key of a sentence in the interface. */
export type WebToolRefusalCode = Extract<ConversionRefusalCode, (typeof WEB_TOOL_REFUSAL_CODES)[number]>;

export class WebToolRefusal extends ConversionFailedError {
  override readonly refusalCode: WebToolRefusalCode;
  override readonly retryable = false;

  constructor(
    readonly status: number,
    readonly code: WebToolRefusalCode,
    message: string
  ) {
    super(message);
    this.name = 'WebToolRefusal';
    this.refusalCode = code;
  }
}

const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
/** Maximum binary byte size accepted for a watermark image attachment (5 MiB). */
export const MAX_WATERMARK_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ToolOptionAttachments {
  watermarkImageBase64?: string;
  watermarkImageType?: 'png' | 'jpeg';
}

export interface WebToolFile {
  name: string;
  buffer: Buffer;
}

export interface ExtractedEntry {
  name: string;
  size: number;
  mimeType: string;
  buffer: Buffer;
}

export type WebToolOutput =
  | { kind: 'file'; filename: string; mimeType: string; buffer: Buffer }
  | { kind: 'entries'; entries: ExtractedEntry[] }
  | { kind: 'json'; payload: Record<string, unknown> };

const ARCHIVE_INPUT_EXTENSIONS = [
  'zip',
  '7z',
  'rar',
  'tar',
  'tar.gz',
  'tgz',
  'tar.bz2',
  'tbz2',
  'tbz',
  'tar.xz',
  'txz',
  'tar.zst',
  'tzst',
  'bz2',
  'xz',
  'zst',
  'gz',
] as const;
const COMPOUND_ARCHIVE_EXTENSIONS = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst'] as const;
const PDF_EXTENSION = 'pdf';
const OPAQUE_MIME_TYPE = 'application/octet-stream';

/** The tools that take exactly one file. */
const SINGLE_FILE_TOOLS: ReadonlySet<ApiTool> = new Set<ApiTool>([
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
]);

function extensionOfName(name: string): string {
  const lower = name.toLowerCase();
  for (const compound of COMPOUND_ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(compound)) {
      return compound.slice(1);
    }
  }
  return path.extname(lower).replace(/^\./, '');
}

/** The archive extension or format id a tool reads a file as; `tgz` is read as `tar.gz`. */
function archiveExtensionOf(name: string): string | undefined {
  const ext = extensionOfName(name);
  return (ARCHIVE_INPUT_EXTENSIONS as readonly string[]).includes(ext) ? ext : undefined;
}

function refuseFileCount(tool: ApiTool, count: number): void {
  if (count === 0) throw new WebToolRefusal(HTTP_BAD_REQUEST, 'file_required', 'Missing required "files" in multipart request.');
  if (SINGLE_FILE_TOOLS.has(tool)) {
    if (count > 1) throw new WebToolRefusal(HTTP_BAD_REQUEST, 'too_many_files', `This tool takes one file; the request has ${count}.`);
    return;
  }
  if (count > MAX_TOOL_FILES) {
    throw new WebToolRefusal(HTTP_BAD_REQUEST, 'too_many_files', `A run takes at most ${MAX_TOOL_FILES} files; the request has ${count}.`);
  }
  if (tool === 'merge' && count < MIN_MERGE_FILES) {
    throw new WebToolRefusal(HTTP_BAD_REQUEST, 'too_few_files', `A merge needs at least ${MIN_MERGE_FILES} files; the request has ${count}.`);
  }
}

const pdfExtensionOf = (name: string): string | undefined => (extensionOfName(name) === PDF_EXTENSION ? PDF_EXTENSION : undefined);

function expectedExtension(tool: ApiTool, name: string): { extension?: string; kind: string } {
  if (tool === 'archive-extract') {
    return {
      extension: archiveExtensionOf(name),
      kind: 'an archive (ZIP, 7Z, RAR, TAR, TAR.GZ/TGZ, TAR.BZ2/TBZ2/TBZ, TAR.XZ/TXZ, TAR.ZST/TZST, BZ2, XZ, ZST or GZ)',
    };
  }
  if (tool === 'edit-metadata') {
    const ext = extensionOfName(name);
    return {
      extension: METADATA_WRITE_FORMATS.includes(ext) ? ext : undefined,
      kind: `a supported metadata container (${METADATA_WRITE_FORMATS.join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'create-thumbnail') {
    const ext = extensionOfName(name);
    const def = getFormatByExtension(ext);
    const supported =
      def !== undefined &&
      (def.category === 'image' || def.category === 'video' || def.targetFormats.includes('png'));
    return {
      extension: supported ? ext : undefined,
      kind: 'an image, video, or document that converts to PNG',
    };
  }
  if (tool === 'media-package') {
    const ext = extensionOfName(name);
    return {
      extension: MEDIA_PACKAGE_INPUT_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `a supported media file (${[...MEDIA_PACKAGE_INPUT_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'watermark-image') {
    const ext = extensionOfName(name);
    return {
      extension: IMAGE_WATERMARK_FORMATS.has(ext) ? ext : undefined,
      kind: `a supported image (${[...IMAGE_WATERMARK_FORMATS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'watermark-video') {
    const ext = extensionOfName(name);
    return {
      extension: VIDEO_WATERMARK_FORMATS.has(ext) ? ext : undefined,
      kind: `a supported video (${[...VIDEO_WATERMARK_FORMATS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'resize-image' || tool === 'crop-image') {
    const ext = extensionOfName(name);
    return {
      extension: IMAGE_UTILITY_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `a supported image (${[...IMAGE_UTILITY_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'remove-exif') {
    const ext = extensionOfName(name);
    return {
      extension: REMOVE_EXIF_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `a supported image (${[...REMOVE_EXIF_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'trim-video') {
    const ext = extensionOfName(name);
    return {
      extension: TRIM_VIDEO_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `a supported video (${[...TRIM_VIDEO_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'trim-audio') {
    const ext = extensionOfName(name);
    return {
      extension: TRIM_AUDIO_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `an audio file (${[...TRIM_AUDIO_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  if (tool === 'extract-audio') {
    const ext = extensionOfName(name);
    return {
      extension: EXTRACT_AUDIO_INPUT_EXTENSIONS.has(ext) ? ext : undefined,
      kind: `a supported audio or video file (${[...EXTRACT_AUDIO_INPUT_EXTENSIONS].join(', ').toUpperCase()})`,
    };
  }
  return { extension: pdfExtensionOf(name), kind: 'a PDF' };
}

/** Expected format extension used for magic-byte spoof checking on `tool`, or undefined for `archive-create` or unsupported names. */
export function expectedToolInputExtension(tool: ApiTool, name: string): string | undefined {
  if (tool === 'archive-create') return undefined;
  return expectedExtension(tool, name).extension;
}

function refuseUnreadableInput(tool: ApiTool, file: WebToolFile): void {
  if (file.buffer.length === 0) {
    throw new WebToolRefusal(HTTP_BAD_REQUEST, 'empty_file', `The file "${file.name}" is empty.`);
  }
  if (tool === 'archive-create') return;
  const { extension, kind } = expectedExtension(tool, file.name);
  if (extension === undefined) {
    throw new WebToolRefusal(HTTP_BAD_REQUEST, 'unsupported_input', `The file "${file.name}" is not ${kind}.`);
  }
  if (tool === 'repair-pdf') {
    // Allow PDF salvage even when leading junk precedes `%PDF-`; `repairPdf` checks the first 1024 bytes fail-closed.
    return;
  }
  try {
    assertNotSpoofedFile(file.buffer, extension, file.name);
  } catch (error) {
    throw new WebToolRefusal(HTTP_BAD_REQUEST, 'spoofed_file', error instanceof Error ? error.message : 'The file does not match its extension.');
  }
}

/** Refuses an upload list whose file count, aggregate byte size, or filenames violate tool limits before allocating file buffers. */
export function assertToolUploadMetadata(tool: ApiTool, uploads: readonly { name: string; size: number }[]): void {
  refuseFileCount(tool, uploads.length);
  const total = uploads.reduce((sum, file) => sum + file.size, 0);
  if (total > SINGLE_REQUEST_FILE_MAX_BYTES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', 'The files together are larger than one request takes.');
  }
  for (const file of uploads) {
    if (file.size === 0) {
      throw new WebToolRefusal(HTTP_BAD_REQUEST, 'empty_file', `The file "${file.name}" is empty.`);
    }
    if (tool === 'archive-create') continue;
    const { extension, kind } = expectedExtension(tool, file.name);
    if (extension === undefined) {
      throw new WebToolRefusal(HTTP_BAD_REQUEST, 'unsupported_input', `The file "${file.name}" is not ${kind}.`);
    }
  }
}

/** Refuses a run whose files are the wrong number, the wrong kind, empty or together over the size of one request. */
export function assertToolInput(tool: ApiTool, files: readonly WebToolFile[]): void {
  refuseFileCount(tool, files.length);
  const total = files.reduce((sum, file) => sum + file.buffer.length, 0);
  if (total > SINGLE_REQUEST_FILE_MAX_BYTES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', 'The files together are larger than one request takes.');
  }
  for (const file of files) refuseUnreadableInput(tool, file);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function refuseOptions(message: string): never {
  throw new WebToolRefusal(HTTP_BAD_REQUEST, 'invalid_options', message);
}

const VALID_WATERMARK_POSITIONS: ReadonlySet<string> = new Set([
  'tile',
  'top-left',
  'top-center',
  'top-right',
  'center-left',
  'center',
  'center-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]);
const WATERMARK_COLOR_RE = /^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})|rgb\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*\))$/;
const WATERMARK_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_PROTECT_PRINT: ReadonlySet<string> = new Set(['none', 'low', 'full']);
const VALID_PROTECT_MODIFY: ReadonlySet<string> = new Set(['none', 'assembly', 'annotate', 'form', 'all']);
const VALID_PROTECT_PERMISSION_KEYS: ReadonlySet<string> = new Set(['print', 'modify', 'extract', 'annotate']);

/** A page specification the engines read: text, of a length the options field already bounds. */
function pageSpecOf(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') refuseOptions(`"${name}" must be text.`);
  return value;
}

function optionalBoundedPassword(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') refuseOptions(`"${label}" must be a string.`);
  if (value.length > MAX_PASSWORD_LENGTH) {
    refuseOptions(`"${label}" exceeds maximum length (${MAX_PASSWORD_LENGTH} characters).`);
  }
  return value;
}

function splitOptionsOf(value: unknown, top: Record<string, unknown>): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) refuseOptions('"split" must be an object.');
  const target = isPlainObject(value) ? value : top;
  const { ranges, everyNPages } = target;
  if (everyNPages !== undefined && (typeof everyNPages !== 'number' || !Number.isInteger(everyNPages) || everyNPages < 1)) {
    refuseOptions('"split.everyNPages" must be a whole number >= 1.');
  }
  const result: WebToolOptions = {
    split: { ranges: pageSpecOf(ranges, 'split.ranges'), everyNPages: everyNPages as number | undefined },
  };
  const password = optionalBoundedPassword(top.password, 'password');
  if (password !== undefined) result.password = password;
  if (top.confirmEditRights === true) result.confirmEditRights = true;
  return result;
}

function parseRotationEntry(item: unknown, idx: number): { rotation: PdfRotationDegrees; pages?: string } {
  if (!isPlainObject(item)) refuseOptions(`"rotate.rotations[${idx}]" must be an object.`);
  const hasRotation = item.rotation !== undefined;
  const hasAngle = item.angle !== undefined;
  if (!hasRotation && !hasAngle) {
    refuseOptions(`"rotate.rotations[${idx}].rotation" must be 90, 180 or 270.`);
  }
  if (hasRotation && hasAngle && item.rotation !== item.angle) {
    refuseOptions(`"rotate.rotations[${idx}]" must not specify conflicting "rotation" and "angle" values.`);
  }
  const rot = hasRotation ? item.rotation : item.angle;
  if (rot !== 90 && rot !== 180 && rot !== 270) {
    refuseOptions(`"rotate.rotations[${idx}].rotation" must be 90, 180 or 270.`);
  }
  return { rotation: rot as PdfRotationDegrees, pages: pageSpecOf(item.pages, `rotate.rotations[${idx}].pages`) };
}

function parseRotationsList(list: unknown): Array<{ rotation: PdfRotationDegrees; pages?: string }> {
  if (!Array.isArray(list) || list.length === 0) {
    refuseOptions('"rotate.rotations" must be a non-empty array.');
  }
  return list.map((item, idx) => parseRotationEntry(item, idx));
}

function rotateOptionsOf(value: unknown, top: Record<string, unknown>): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) refuseOptions('"rotate" must be an object.');
  const target = isPlainObject(value) ? value : top;
  const password = optionalBoundedPassword(top.password, 'password');
  if (target.rotations !== undefined) {
    if (target.rotation !== undefined) {
      refuseOptions('Give either "rotate.rotation" or "rotate.rotations", not both.');
    }
    const result: WebToolOptions = {
      rotate: { rotations: parseRotationsList(target.rotations) },
    };
    if (password !== undefined) result.password = password;
    if (top.confirmEditRights === true) result.confirmEditRights = true;
    return result;
  }
  const rotation = target.rotation ?? 90;
  if (rotation !== 90 && rotation !== 180 && rotation !== 270) {
    refuseOptions('"rotate.rotation" must be 90, 180 or 270.');
  }
  const result: WebToolOptions = {
    rotate: { rotation: rotation as PdfRotationDegrees, pages: pageSpecOf(target.pages, 'rotate.pages') },
  };
  if (password !== undefined) result.password = password;
  if (top.confirmEditRights === true) result.confirmEditRights = true;
  return result;
}

function parseProtectPermissions(raw: unknown): PdfProtectOptions['permissions'] {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) refuseOptions('"protect.permissions" must be an object.');
  for (const key of Object.keys(raw)) {
    if (!VALID_PROTECT_PERMISSION_KEYS.has(key)) {
      refuseOptions(`Unknown "protect.permissions" property "${key}".`);
    }
  }
  if (raw.print !== undefined && (typeof raw.print !== 'string' || !VALID_PROTECT_PRINT.has(raw.print))) {
    refuseOptions('"protect.permissions.print" must be "none", "low", or "full".');
  }
  if (raw.modify !== undefined && (typeof raw.modify !== 'string' || !VALID_PROTECT_MODIFY.has(raw.modify))) {
    refuseOptions('"protect.permissions.modify" must be "none", "assembly", "annotate", "form", or "all".');
  }
  if (raw.extract !== undefined && typeof raw.extract !== 'boolean') {
    refuseOptions('"protect.permissions.extract" must be a boolean.');
  }
  if (raw.annotate !== undefined && typeof raw.annotate !== 'boolean') {
    refuseOptions('"protect.permissions.annotate" must be a boolean.');
  }
  return {
    ...(raw.print !== undefined ? { print: raw.print as NonNullable<PdfProtectOptions['permissions']>['print'] } : {}),
    ...(raw.modify !== undefined ? { modify: raw.modify as NonNullable<PdfProtectOptions['permissions']>['modify'] } : {}),
    ...(raw.extract !== undefined ? { extract: raw.extract } : {}),
    ...(raw.annotate !== undefined ? { annotate: raw.annotate } : {}),
  };
}

function protectOptionsOf(value: unknown, top: Record<string, unknown>): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) refuseOptions('"protect" must be an object.');
  const target = isPlainObject(value) ? value : top;
  const keyLength = target.keyLength ?? 256;
  if (keyLength !== 128 && keyLength !== 256) refuseOptions('"protect.keyLength" must be 128 or 256.');
  return {
    protect: {
      userPassword: optionalBoundedPassword(target.userPassword, 'protect.userPassword'),
      ownerPassword: optionalBoundedPassword(target.ownerPassword, 'protect.ownerPassword'),
      keyLength: keyLength as 128 | 256,
      permissions: parseProtectPermissions(target.permissions),
    },
    password: optionalBoundedPassword(top.password, 'password'),
    confirmEditRights: top.confirmEditRights === true,
  };
}

function pdfAccessOptionsOf(target: Record<string, unknown>, top: Record<string, unknown>): { password: string | undefined; confirmEditRights: boolean } {
  const rawPassword = target.password !== undefined ? target.password : top.password;
  const password = optionalBoundedPassword(rawPassword, 'password');
  const confirmEditRights = target.confirmEditRights === true || top.confirmEditRights === true;
  return { password, confirmEditRights };
}

function unlockOptionsOf(value: unknown, top: Record<string, unknown>): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) refuseOptions('"unlock" must be an object.');
  const target = isPlainObject(value) ? value : top;
  const { password, confirmEditRights } = pdfAccessOptionsOf(target, top);
  return { unlock: { password, confirmEditRights }, password, confirmEditRights };
}

function parseWatermarkNumber(value: unknown, label: string, min?: number, max?: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    refuseOptions(`"${label}" must be a finite number.`);
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    refuseOptions(`"${label}" must be between ${min} and ${max}.`);
  }
  return value;
}

function parseWatermarkTextFields(target: Record<string, unknown>, fallbackText: string | undefined) {
  if (target.text !== undefined && typeof target.text !== 'string') {
    refuseOptions('"watermark.text" must be a string.');
  }
  if (target.fontColor !== undefined) {
    if (typeof target.fontColor !== 'string') {
      refuseOptions('"watermark.fontColor" must be a string.');
    }
    if (!WATERMARK_COLOR_RE.test(target.fontColor)) {
      throw new UnsupportedOptionError('"watermark.fontColor" must be a #rgb, #rrggbb, or rgb(r,g,b) color.');
    }
  }
  if (
    target.fontFamily !== undefined &&
    (typeof target.fontFamily !== 'string' ||
      target.fontFamily.trim().length === 0 ||
      target.fontFamily.length > 128 ||
      WATERMARK_CONTROL_CHAR_RE.test(target.fontFamily))
  ) {
    refuseOptions('"watermark.fontFamily" must be a non-empty string up to 128 characters.');
  }
  return {
    text: typeof target.text === 'string' ? target.text : fallbackText,
    fontSize: parseWatermarkNumber(target.fontSize, 'watermark.fontSize', 6, 200),
    fontColor: typeof target.fontColor === 'string' ? target.fontColor : undefined,
    ...(typeof target.fontFamily === 'string' ? { fontFamily: target.fontFamily } : {}),
  };
}

function parseWatermarkPlacementFields(target: Record<string, unknown>) {
  if (target.position !== undefined && (typeof target.position !== 'string' || !VALID_WATERMARK_POSITIONS.has(target.position))) {
    refuseOptions('"watermark.position" must be a supported position.');
  }
  if (target.layer !== undefined && target.layer !== 'over' && target.layer !== 'under') {
    refuseOptions('"watermark.layer" must be "over" or "under".');
  }
  return {
    opacity: parseWatermarkNumber(target.opacity, 'watermark.opacity', 0, 1),
    rotation: parseWatermarkNumber(target.rotation, 'watermark.rotation'),
    position: typeof target.position === 'string' ? (target.position as PdfWatermarkOptions['position']) : undefined,
    layer: (target.layer ?? 'over') as 'over' | 'under',
  };
}

function watermarkOptionsOf(
  value: unknown,
  top: Record<string, unknown>,
  attachments?: ToolOptionAttachments
): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) {
    refuseOptions('"watermark" must be an object.');
  }
  const rawTarget = isPlainObject(value) ? value : top;
  const target = attachments?.watermarkImageBase64
    ? {
        ...rawTarget,
        type: 'image',
        image: attachments.watermarkImageBase64,
        ...(rawTarget.imageType === undefined && attachments.watermarkImageType
          ? { imageType: attachments.watermarkImageType }
          : {}),
      }
    : rawTarget;
  const { password, confirmEditRights } = pdfAccessOptionsOf(target, top);
  const imageFields = parseWatermarkImageFields(target, refuseOptions);
  const fallbackText = imageFields.type === 'image' ? undefined : 'CONFIDENTIAL';
  return {
    watermark: {
      ...imageFields,
      ...parseWatermarkTextFields(target, fallbackText),
      ...parseWatermarkPlacementFields(target),
      pages: pageSpecOf(target.pages, 'watermark.pages'),
      ...(password !== undefined ? { password } : {}),
      ...(confirmEditRights ? { confirmEditRights } : {}),
    },
    password,
    confirmEditRights,
  };
}

function pageOpsOptionsOf(
  tool: 'extract-pages' | 'delete-pages',
  optionKey: string,
  value: unknown,
  top: Record<string, unknown>
): WebToolOptions {
  if (value !== undefined && !isPlainObject(value)) {
    refuseOptions(`"${optionKey}" must be an object.`);
  }
  const target = isPlainObject(value) ? value : top;
  const { password, confirmEditRights } = pdfAccessOptionsOf(target, top);
  const rawPages = target.pages !== undefined ? target.pages : top.pages;
  const pages = pageSpecOf(rawPages, `${tool}.pages`) ?? '1';
  return tool === 'extract-pages'
    ? { extractPages: { pages, password, confirmEditRights }, password, confirmEditRights }
    : { deletePages: { pages, password, confirmEditRights }, password, confirmEditRights };
}

function resolveParsedTarget(value: unknown, fallback: Record<string, unknown>, label: string): Record<string, unknown> {
  if (value !== undefined && !isPlainObject(value)) {
    refuseOptions(`"${label}" must be an object.`);
  }
  return isPlainObject(value) ? value : fallback;
}

function emptyOptionsForTool(tool: ApiTool): WebToolOptions {
  if (tool === 'rotate') return rotateOptionsOf(undefined, {});
  if (tool === 'create-thumbnail') return createThumbnailOptionsOf({}, refuseOptions);
  if (tool === 'media-package') return mediaPackageOptionsOf({}, refuseOptions);
  if (tool === 'reorder-pages') return reorderPagesOptionsOf({}, { password: undefined, confirmEditRights: false }, pageSpecOf, refuseOptions);
  if (tool === 'sign-pdf') return signPdfOptionsOf({}, { password: undefined, confirmEditRights: false }, refuseOptions);
  if (tool === 'redact-pdf') return redactPdfOptionsOf({}, { password: undefined, confirmEditRights: false }, pageSpecOf, refuseOptions);
  if (tool === 'edit-metadata') return editMetadataOptionsOf({}, { password: undefined, confirmEditRights: false }, refuseOptions);
  if (tool === 'resize-image') return resizeImageOptionsOf({ width: 1280, fit: 'inside' }, refuseOptions);
  if (tool === 'crop-image') return cropImageOptionsOf({ width: 512, height: 512 }, refuseOptions);
  if (tool === 'trim-video' || tool === 'trim-audio') return trimMediaOptionsOf({ start: '00:00:00' }, refuseOptions);
  if (tool === 'extract-audio') return extractAudioOptionsOf({}, refuseOptions);
  if (tool === 'crop-pdf') return cropPdfOptionsOf({}, { password: undefined, confirmEditRights: false }, pageSpecOf, refuseOptions);
  return {};
}

type ToolOptionParser = (parsed: Record<string, unknown>) => WebToolOptions;

const TOOL_OPTION_PARSERS: Record<ApiTool, ToolOptionParser> = {
  'archive-create': (parsed) => archiveCreateOptionsOf(parsed, refuseOptions),
  split: (parsed) => splitOptionsOf(parsed.split, parsed),
  rotate: (parsed) => rotateOptionsOf(parsed.rotate, parsed),
  protect: (parsed) => protectOptionsOf(parsed.protect, parsed),
  unlock: (parsed) => unlockOptionsOf(parsed.unlock, parsed),
  watermark: (parsed) => watermarkOptionsOf(parsed.watermark, parsed),
  'watermark-image': (parsed) => watermarkOptionsOf(parsed.watermark, parsed),
  'watermark-video': (parsed) => watermarkOptionsOf(parsed.watermark, parsed),
  'extract-pages': (parsed) => {
    const hasCamel = parsed.extractPages !== undefined;
    return pageOpsOptionsOf('extract-pages', hasCamel ? 'extractPages' : 'extract-pages', hasCamel ? parsed.extractPages : parsed['extract-pages'], parsed);
  },
  'delete-pages': (parsed) => {
    const hasCamel = parsed.deletePages !== undefined;
    return pageOpsOptionsOf('delete-pages', hasCamel ? 'deletePages' : 'delete-pages', hasCamel ? parsed.deletePages : parsed['delete-pages'], parsed);
  },
  'reorder-pages': (parsed) => {
    const target = resolveParsedTarget(parsed.reorder ?? parsed['reorder-pages'], parsed, 'reorder');
    return reorderPagesOptionsOf(target, pdfAccessOptionsOf(target, parsed), pageSpecOf, refuseOptions);
  },
  'sign-pdf': (parsed) => {
    const target = resolveParsedTarget(parsed.sign ?? parsed['sign-pdf'], parsed, 'sign');
    return signPdfOptionsOf(target, pdfAccessOptionsOf(target, parsed), refuseOptions);
  },
  'redact-pdf': (parsed) => {
    const target = resolveParsedTarget(parsed.redact ?? parsed['redact-pdf'], parsed, 'redact');
    return redactPdfOptionsOf(target, pdfAccessOptionsOf(target, parsed), pageSpecOf, refuseOptions);
  },
  'edit-metadata': (parsed) => {
    const target = resolveParsedTarget(parsed.metadata ?? parsed['edit-metadata'], parsed, 'metadata');
    return editMetadataOptionsOf(target, pdfAccessOptionsOf(target, parsed), refuseOptions);
  },
  'create-thumbnail': (parsed) => {
    const target = resolveParsedTarget(parsed.thumbnail ?? parsed['create-thumbnail'], parsed, 'thumbnail');
    return createThumbnailOptionsOf(target, refuseOptions);
  },
  'media-package': (parsed) => {
    const target = resolveParsedTarget(parsed.packaging ?? parsed['media-package'], parsed, 'packaging');
    return mediaPackageOptionsOf(target, refuseOptions);
  },
  'resize-image': (parsed) => {
    const target = resolveParsedTarget(parsed.resize ?? parsed['resize-image'], parsed, 'resize');
    return resizeImageOptionsOf(target, refuseOptions);
  },
  'crop-image': (parsed) => {
    const target = resolveParsedTarget(parsed.crop ?? parsed['crop-image'], parsed, 'crop');
    return cropImageOptionsOf(target, refuseOptions);
  },
  'remove-exif': () => removeExifOptionsOf(),
  'trim-video': (parsed) => {
    const target = resolveParsedTarget(parsed.trim ?? parsed['trim-video'], parsed, 'trim');
    return trimMediaOptionsOf(target, refuseOptions);
  },
  'trim-audio': (parsed) => {
    const target = resolveParsedTarget(parsed.trim ?? parsed['trim-audio'], parsed, 'trim');
    return trimMediaOptionsOf(target, refuseOptions);
  },
  'extract-audio': (parsed) => {
    const target = resolveParsedTarget(parsed.extractAudio ?? parsed['extract-audio'], parsed, 'extractAudio');
    return extractAudioOptionsOf(target, refuseOptions);
  },
  'archive-extract': (parsed) => archiveExtractOptionsOf(parsed, refuseOptions),
  merge: (parsed) => {
    const password = optionalBoundedPassword(parsed.password, 'password');
    return password !== undefined ? { password } : {};
  },
  'page-numbers': (parsed) => {
    const target = resolveParsedTarget(parsed.pageNumbers ?? parsed['page-numbers'], parsed, 'pageNumbers');
    return pageNumbersOptionsOf(target, pdfAccessOptionsOf(target, parsed), pageSpecOf, refuseOptions);
  },
  'repair-pdf': (parsed) => {
    const { password, confirmEditRights } = pdfAccessOptionsOf(parsed, parsed);
    return {
      ...(password !== undefined ? { password } : {}),
      ...(confirmEditRights ? { confirmEditRights: true } : {}),
    };
  },
  'linearize-pdf': (parsed) => {
    const { password, confirmEditRights } = pdfAccessOptionsOf(parsed, parsed);
    return {
      ...(password !== undefined ? { password } : {}),
      ...(confirmEditRights ? { confirmEditRights: true } : {}),
    };
  },
  'flatten-pdf': (parsed) => {
    const { password, confirmEditRights } = pdfAccessOptionsOf(parsed, parsed);
    return {
      ...(password !== undefined ? { password } : {}),
      ...(confirmEditRights ? { confirmEditRights: true } : {}),
    };
  },
  'verify-pdf-signature': () => ({}),
  'crop-pdf': (parsed) => {
    const target = resolveParsedTarget(parsed.cropPdf ?? parsed.crop ?? parsed['crop-pdf'], parsed, 'cropPdf');
    return cropPdfOptionsOf(target, pdfAccessOptionsOf(target, parsed), pageSpecOf, refuseOptions);
  },
  'nup-pdf': (parsed) => {
    const target = resolveParsedTarget(parsed.nup ?? parsed['nup-pdf'], parsed, 'nup');
    return nupPdfOptionsOf(target, pdfAccessOptionsOf(target, parsed), refuseOptions);
  },
};

/** Reads an optional `watermarkImage` multipart file part under the 5 MiB binary cap. */
export async function readWatermarkImageAttachment(form: FormData): Promise<ToolOptionAttachments | undefined> {
  const entry = form.get('watermarkImage');
  if (!(entry instanceof Blob) || entry.size === 0) return undefined;
  if (entry.size > MAX_WATERMARK_IMAGE_BYTES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', 'Watermark image exceeds 5 MiB limit.');
  }
  const bytes = Buffer.from(await entry.arrayBuffer());
  if (bytes.length > MAX_WATERMARK_IMAGE_BYTES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', 'Watermark image exceeds 5 MiB limit.');
  }
  let watermarkImageType: 'png' | 'jpeg' | undefined;
  if (entry.type === 'image/png') watermarkImageType = 'png';
  else if (entry.type === 'image/jpeg' || entry.type === 'image/jpg') watermarkImageType = 'jpeg';
  return { watermarkImageBase64: bytes.toString('base64'), watermarkImageType };
}

/**
 * The options of a request, as much of them as the tool reads: the field is bounded, and only the keys of the tool are
 * copied, so nothing else the body names reaches an engine.
 */
export function parseToolOptions(
  tool: ApiTool,
  raw: string | undefined,
  attachments?: ToolOptionAttachments
): WebToolOptions {
  if (!raw) {
    if (isWatermarkTool(tool) && attachments?.watermarkImageBase64) {
      return watermarkOptionsOf(undefined, {}, attachments);
    }
    return emptyOptionsForTool(tool);
  }
  const limit =
    isWatermarkTool(tool) || tool === 'sign-pdf' ? MAX_TOOL_ATTACHMENT_OPTIONS_CHARS : MAX_TOOL_OPTIONS_CHARS;
  if (raw.length > limit) refuseOptions(`The "options" field may be at most ${limit} characters.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuseOptions('Invalid JSON format for "options" parameter.');
  }
  if (!isPlainObject(parsed)) refuseOptions('The "options" field must be a JSON object.');
  if (isWatermarkTool(tool) && attachments?.watermarkImageBase64) {
    return watermarkOptionsOf(parsed.watermark, parsed, attachments);
  }
  return TOOL_OPTION_PARSERS[tool](parsed);
}

const mimeTypeOfName = (name: string): string => getFormatByExtension(extensionOfName(name))?.mimeType ?? OPAQUE_MIME_TYPE;

/** The caps of an extraction for an answer: the entries and the inflated bytes the answer lists, counted as they are unpacked. */
export const WEB_EXTRACTION_LIMITS: ArchiveExtractionLimits = {
  MAX_FILES: MAX_EXTRACTED_ENTRIES,
  MAX_UNCOMPRESSED_SIZE: MAX_EXTRACTED_BYTES,
  MAX_RATIO: ARCHIVE_SECURITY_LIMITS.MAX_RATIO,
};

function tooLargeToList(): WebToolRefusal {
  return new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', `The files in the archive are larger than the ${MAX_EXTRACTED_BYTES / (1024 * 1024)} MiB one answer lists.`);
}

/** The files of an archive, unpacked under the caps of the answer; a TAR that passes them is a 413 as the other formats are. */
async function unpacked(archive: WebToolFile, options: WebToolOptions, signal?: AbortSignal): Promise<{ filename: string; buffer: Buffer }[]> {
  try {
    return await runArchiveExtractTool(archive, options, WEB_EXTRACTION_LIMITS, signal);
  } catch (error) {
    if (error instanceof ConversionFailedError && error.message.startsWith('Archive bomb detected')) throw tooLargeToList();
    throw error;
  }
}

export function fileOutput(filename: string, mimeType: string, buffer: Buffer): WebToolOutput {
  if (buffer.length > MAX_TOOL_OUTPUT_BYTES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', `The result is larger than the ${MAX_TOOL_OUTPUT_BYTES / (1024 * 1024)} MiB one answer carries.`);
  }
  return { kind: 'file', filename, mimeType, buffer };
}

function listedEntries(extracted: readonly { filename: string; buffer: Buffer }[]): ExtractedEntry[] {
  if (extracted.length > MAX_EXTRACTED_ENTRIES) {
    throw new WebToolRefusal(HTTP_PAYLOAD_TOO_LARGE, 'input_over_limit', `The archive holds ${extracted.length} files; at most ${MAX_EXTRACTED_ENTRIES} are listed.`);
  }
  const total = extracted.reduce((sum, entry) => sum + entry.buffer.length, 0);
  if (total > MAX_EXTRACTED_BYTES) throw tooLargeToList();
  const used = new Set<string>();
  return extracted.map((entry, index) => {
    const leaf = sanitizeNodeOutputFilename(entry.filename, `file_${index + 1}`);
    const { name: stem, ext } = path.parse(leaf);
    let name = leaf;
    for (let copy = 1; used.has(name); copy++) name = `${stem} (${copy})${ext}`;
    used.add(name);
    return { name, size: entry.buffer.length, mimeType: mimeTypeOfName(name), buffer: entry.buffer };
  });
}

function nestedPdfAccessOf(tool: ApiTool, options: WebToolOptions): { password?: string; confirmEditRights?: boolean } | undefined {
  if (tool === 'extract-pages') return options.extractPages;
  if (tool === 'delete-pages') return options.deletePages;
  if (tool === 'reorder-pages') return options.reorder;
  if (tool === 'watermark') return options.watermark;
  if (tool === 'sign-pdf') return options.sign;
  if (tool === 'redact-pdf') return options.redact;
  if (tool === 'edit-metadata') return options.metadata;
  if (tool === 'page-numbers') return options.pageNumbers;
  if (tool === 'crop-pdf') return options.cropPdf;
  if (tool === 'nup-pdf') return options.nup;
  return undefined;
}

function resolveWebToolPdfAccess(tool: ApiTool, options: WebToolOptions, signal?: AbortSignal) {
  const toolAccess = nestedPdfAccessOf(tool, options);
  const confirmEditRights =
    options.confirmEditRights === true || toolAccess?.confirmEditRights === true || options.unlock?.confirmEditRights === true
      ? true
      : (options.confirmEditRights ?? toolAccess?.confirmEditRights ?? options.unlock?.confirmEditRights);
  return {
    password: options.password ?? toolAccess?.password ?? options.unlock?.password,
    confirmEditRights,
    signal,
  };
}

type ToolRunnerContext = {
  files: readonly WebToolFile[];
  first: WebToolFile;
  base: string;
  options: WebToolOptions;
  access: ReturnType<typeof resolveWebToolPdfAccess>;
  signal?: AbortSignal;
};

type WebToolRunner = (ctx: ToolRunnerContext) => Promise<WebToolOutput>;

async function runSingleOutputTool(
  runner: () => Promise<{ filename: string; mimeType: string; buffer: Buffer }>
): Promise<WebToolOutput> {
  const out = await runner();
  return fileOutput(out.filename, out.mimeType, out.buffer);
}

function resolveToolExt(tool: ApiTool, name: string): string {
  return expectedExtension(tool, name).extension ?? extensionOfName(name);
}

const WEB_TOOL_RUNNERS: Readonly<Record<ApiTool, WebToolRunner>> = {
  merge: async ({ files, access, signal }) =>
    fileOutput(
      'merged.pdf',
      'application/pdf',
      await mergePdfBuffers(files.map((file) => file.buffer), {
        signal,
        names: files.map((file) => file.name),
        confirmEditRights: access.confirmEditRights,
        passwords: access.password ? files.map(() => access.password!) : undefined,
      })
    ),
  'archive-create': ({ files, options, signal }) =>
    runSingleOutputTool(() => runArchiveCreateTool(files, options, signal)),
  'archive-extract': async ({ first, options, signal }) => ({
    kind: 'entries',
    entries: listedEntries(await unpacked(first, options, signal)),
  }),
  split: async ({ first, base, options, access, signal }) =>
    fileOutput(`${base}-split.zip`, 'application/zip', await splitPdfPages(first.buffer, options.split, access, base, signal)),
  rotate: async ({ first, base, options, access, signal }) =>
    fileOutput(`${base}-rotated.pdf`, 'application/pdf', await rotatePdfPages(first.buffer, options.rotate as PdfRotateOptions, access, signal)),
  protect: async ({ first, base, options, access }) =>
    fileOutput(`${base}-protected.pdf`, 'application/pdf', await protectPdf(first.buffer, options.protect as PdfProtectOptions, access)),
  unlock: async ({ first, base, access }) =>
    fileOutput(`${base}-unlocked.pdf`, 'application/pdf', await unlockPdf(first.buffer, access)),
  watermark: async ({ first, base, options, access }) =>
    fileOutput(`${base}-watermarked.pdf`, 'application/pdf', await applyPdfWatermark(first.buffer, options.watermark as PdfWatermarkOptions, access)),
  'watermark-image': ({ first, options, signal }) =>
    runSingleOutputTool(() => runImageWatermarkTool(first.buffer, first.name, resolveToolExt('watermark-image', first.name), options, signal)),
  'watermark-video': ({ first, options, signal }) =>
    runSingleOutputTool(() => runVideoWatermarkTool(first.buffer, first.name, resolveToolExt('watermark-video', first.name), options, signal)),
  'extract-pages': async ({ first, base, options, access }) =>
    fileOutput(`${base}-extracted.pdf`, 'application/pdf', await extractPdfPages(first.buffer, options.extractPages?.pages ?? options.pages ?? '1', access)),
  'delete-pages': async ({ first, base, options, access }) =>
    fileOutput(`${base}-deleted.pdf`, 'application/pdf', await deletePdfPages(first.buffer, options.deletePages?.pages ?? options.pages ?? '1', access)),
  'reorder-pages': async ({ first, base, options, access }) =>
    fileOutput(
      `${base}-reordered.pdf`,
      'application/pdf',
      await reorderPdfPages(first.buffer, { order: options.reorder?.order ?? options.pages ?? '1' } as PdfReorderOptions, access)
    ),
  'sign-pdf': ({ first, base, options, access, signal }) =>
    runSingleOutputTool(() => runSignPdfTool(first.buffer, base, options, access, signal)),
  'redact-pdf': ({ first, base, options, access, signal }) =>
    runSingleOutputTool(() => runRedactPdfTool(first.buffer, base, options, access, signal)),
  'edit-metadata': ({ first, options, access, signal }) =>
    runSingleOutputTool(() => runEditMetadataTool(first.buffer, first.name, options, access, signal)),
  'create-thumbnail': ({ first, options, signal }) =>
    runSingleOutputTool(() => runCreateThumbnailTool(first.buffer, first.name, resolveToolExt('create-thumbnail', first.name), options, signal)),
  'media-package': ({ first, options, signal }) =>
    runSingleOutputTool(() => runMediaPackageTool(first.buffer, first.name, resolveToolExt('media-package', first.name), options, signal)),
  'resize-image': ({ first, options, signal }) =>
    runSingleOutputTool(() => runResizeImageTool(first.buffer, first.name, resolveToolExt('resize-image', first.name), options, signal)),
  'crop-image': ({ first, options, signal }) =>
    runSingleOutputTool(() => runCropImageTool(first.buffer, first.name, resolveToolExt('crop-image', first.name), options, signal)),
  'remove-exif': ({ first, signal }) =>
    runSingleOutputTool(() => runRemoveExifTool(first.buffer, first.name, resolveToolExt('remove-exif', first.name), signal)),
  'trim-video': ({ first, options, signal }) =>
    runSingleOutputTool(() => runTrimMediaTool(first.buffer, first.name, resolveToolExt('trim-video', first.name), options, signal)),
  'trim-audio': ({ first, options, signal }) =>
    runSingleOutputTool(() => runTrimMediaTool(first.buffer, first.name, resolveToolExt('trim-audio', first.name), options, signal)),
  'extract-audio': ({ first, options, signal }) =>
    runSingleOutputTool(() => runExtractAudioTool(first.buffer, first.name, resolveToolExt('extract-audio', first.name), options, signal)),
  'page-numbers': ({ first, base, options, access }) =>
    runSingleOutputTool(() => runPageNumbersTool(first.buffer, base, options, access)),
  'repair-pdf': ({ first, base, access }) =>
    runSingleOutputTool(() => runRepairPdfTool(first.buffer, base, access)),
  'linearize-pdf': ({ first, base, access }) =>
    runSingleOutputTool(() => runLinearizePdfTool(first.buffer, base, access)),
  'flatten-pdf': ({ first, base, access }) =>
    runSingleOutputTool(() => runFlattenPdfTool(first.buffer, base, access)),
  'verify-pdf-signature': async ({ first, signal }) => ({
    kind: 'json',
    payload: (await runVerifyPdfSignatureTool(first.buffer, signal)) as unknown as Record<string, unknown>,
  }),
  'crop-pdf': ({ first, base, options, access }) =>
    runSingleOutputTool(() => runCropPdfTool(first.buffer, base, options, access)),
  'nup-pdf': ({ first, base, options, access }) =>
    runSingleOutputTool(() => runNupPdfTool(first.buffer, base, options, access)),
};

/**
 * Runs `tool` on `files`, already checked by `assertToolInput`, with the code of the job graph node of the same name.
 */
export async function runWebTool(
  tool: ApiTool,
  files: readonly WebToolFile[],
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<WebToolOutput> {
  const [first] = files;
  const base = path.parse(first.name).name;
  const access = resolveWebToolPdfAccess(tool, options, signal);
  return WEB_TOOL_RUNNERS[tool]({ files, first, base, options, access, signal });
}

export { ALL_API_TOOLS, BACKEND_PDF_TOOLS, WEB_TOOLS, type ApiTool, type BackendPdfTool, type WebTool, type WebToolOptions } from './tool-names';
