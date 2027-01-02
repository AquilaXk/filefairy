import zlib from 'node:zlib';
import {
  compressXz,
  create7zArchiveAsync,
  createTarArchive,
  createZipArchive,
} from '../conversions';
import { ARCHIVE_COMPRESSION_LEVEL_DEFAULT } from '../conversions/archive-compression-level';
import { matchArchiveGlob } from '../conversions/archive-glob';
import {
  deflateRawWithLibdeflate,
  getLibdeflateGzipPath,
  NativeDeflateError,
} from '../conversions/archive-libdeflate';
import { assertArchivePasswordSafe } from '../conversions/archive-password';
import type { ArchiveExtractionLimits } from '../conversions/archive-extraction-safety';
import { compressBzip2Async } from '../conversions/bzip2';
import { gzipInBlocks } from '../conversions/deflate-blocks';
import type { PdfAccess } from '../conversions/pdf-access';
import { cropPdf, type PdfCropOptions } from '../conversions/pdf-postprocess/crop';
import { flattenPdf } from '../conversions/pdf-postprocess/flatten';
import { imposeNupPdf, type PdfNupCount, type PdfNupOptions, type PdfNupOrientation, type PdfNupPageSize } from '../conversions/pdf-postprocess/nup';
import {
  PDF_PAGE_NUMBER_POSITIONS,
  stampPdfPageNumbers,
  type PdfPageNumberOptions,
  type PdfPageNumberPosition,
} from '../conversions/pdf-postprocess/page-numbers';
import { linearizePdf, repairPdf } from '../conversions/pdf-postprocess/repair-linearize';
import { verifyPdfSignatures, type PdfSignatureVerificationReport } from '../conversions/pdf-postprocess/verify-signature';
import { compressZstdNative } from '../conversions/zstd-native';
import { MAX_PASSWORD_LENGTH } from '../api/contracts/pdf-operation-schemas';
import { ARCHIVE_CREATE_FORMATS } from '../jobs/graph-operations';
import { extractGraphArchiveEntries } from '../queue/graph/node-executor';
import { getFormatByExtension } from '../registry';
import { ConversionFailedError } from '../types';
import type { WebToolOptions } from './tool-names';

export type RefuseToolOptionsFn = (message: string) => never;
export type PageSpecParserFn = (value: unknown, label: string) => string | undefined;

/** Formats accepted by `/api/tools/archive-create`, extending the UI set with `tar.zst` and `tar.xz`. */
export const WEB_TOOL_ARCHIVE_CREATE_FORMATS: ReadonlySet<string> = new Set([
  ...ARCHIVE_CREATE_FORMATS,
  'tar.zst',
  'tar.xz',
]);

const ARCHIVE_MIME_TYPES: Readonly<Record<string, string>> = {
  zip: 'application/zip',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  'tar.gz': 'application/gzip',
  'tar.bz2': 'application/x-bzip2',
  'tar.zst': 'application/zstd',
  'tar.xz': 'application/x-xz',
};

const ENCRYPTED_ARCHIVE_CREATE_FORMATS: ReadonlySet<string> = new Set(['zip', '7z']);
const DEFAULT_ARCHIVE_FORMAT = 'zip';
const MIN_ARCHIVE_TOOL_LEVEL = 1;
const MAX_ARCHIVE_TOOL_LEVEL = 9;
const MAX_EXTRACT_ENTRY_PATTERNS = 128;
const MAX_EXTRACT_PATTERN_CHARS = 512;
const LIBDEFLATE_GZIP_MIN_BYTES = 64 * 1024;
const GZIP_HEADER_BYTES = 10;
const GZIP_TRAILER_BYTES = 8;
const UINT32_MODULUS = 0x100000000;
const ZSTD_LEVEL_BY_PRODUCT_LEVEL: Readonly<Record<number, number>> = {
  1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 6,
  6: 8,
  7: 11,
  8: 15,
  9: 19,
};

// eslint-disable-next-line no-control-regex -- reject NUL and control characters in archive paths and PDF text
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const PDF_COLOR_RE = /^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})|rgb\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*\))$/;
const VALID_NUP_COUNTS: ReadonlySet<number> = new Set([2, 4, 6, 9]);
const VALID_NUP_ORIENTATIONS: ReadonlySet<string> = new Set(['auto', 'portrait', 'landscape']);

function parseOptionalPassword(value: unknown, label: string, refuse: RefuseToolOptionsFn): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') refuse(`"${label}" must be a string.`);
  if (value.length > MAX_PASSWORD_LENGTH) {
    refuse(`"${label}" exceeds maximum length (${MAX_PASSWORD_LENGTH} characters).`);
  }
  return value;
}

function validateEntryFilterPattern(raw: unknown, index: number, refuse: RefuseToolOptionsFn): string {
  if (typeof raw !== 'string') refuse(`"entries[${index}]" must be a string.`);
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EXTRACT_PATTERN_CHARS) {
    refuse(`"entries[${index}]" must be 1 to ${MAX_EXTRACT_PATTERN_CHARS} characters.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    refuse(`"entries[${index}]" contains disallowed control characters.`);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || WINDOWS_DRIVE_RE.test(trimmed)) {
    refuse(`"entries[${index}]" must be a relative path without leading slash or drive prefix.`);
  }
  const segments = trimmed.replace(/\\/g, '/').split('/');
  if (segments.some((seg) => seg === '..')) {
    refuse(`"entries[${index}]" must not contain path traversal segments ("..").`);
  }
  return trimmed;
}

/** Validates options for `/api/tools/archive-create`. */
export function archiveCreateOptionsOf(
  parsed: Record<string, unknown>,
  refuse: RefuseToolOptionsFn
): WebToolOptions {
  const format = parsed.format ?? DEFAULT_ARCHIVE_FORMAT;
  if (typeof format !== 'string' || !WEB_TOOL_ARCHIVE_CREATE_FORMATS.has(format)) {
    refuse(`"format" must be one of ${[...WEB_TOOL_ARCHIVE_CREATE_FORMATS].join(', ')}.`);
  }

  let compressionLevel: number | undefined;
  if (parsed.compressionLevel !== undefined) {
    if (
      typeof parsed.compressionLevel !== 'number' ||
      !Number.isInteger(parsed.compressionLevel) ||
      parsed.compressionLevel < MIN_ARCHIVE_TOOL_LEVEL ||
      parsed.compressionLevel > MAX_ARCHIVE_TOOL_LEVEL
    ) {
      refuse(`"compressionLevel" must be an integer from ${MIN_ARCHIVE_TOOL_LEVEL} to ${MAX_ARCHIVE_TOOL_LEVEL}.`);
    }
    compressionLevel = parsed.compressionLevel;
  }

  const password = parseOptionalPassword(parsed.password, 'password', refuse);
  if (password !== undefined && password.length > 0) {
    if (!ENCRYPTED_ARCHIVE_CREATE_FORMATS.has(format)) {
      refuse(`Password encryption is supported only for zip and 7z archives, not "${format}".`);
    }
    try {
      assertArchivePasswordSafe(password);
    } catch (err) {
      refuse(err instanceof Error ? err.message : 'Invalid archive password.');
    }
  }

  return {
    format,
    ...(compressionLevel !== undefined ? { compressionLevel } : {}),
    ...(password !== undefined && password.length > 0 ? { password } : {}),
  };
}

/** Validates options for `/api/tools/archive-extract`. */
export function archiveExtractOptionsOf(
  parsed: Record<string, unknown>,
  refuse: RefuseToolOptionsFn
): WebToolOptions {
  const password = parseOptionalPassword(parsed.password, 'password', refuse);
  let entries: string[] | undefined;
  if (parsed.entries !== undefined) {
    if (!Array.isArray(parsed.entries)) {
      refuse('"entries" must be an array of entry paths or glob patterns.');
    }
    if (parsed.entries.length === 0 || parsed.entries.length > MAX_EXTRACT_ENTRY_PATTERNS) {
      refuse(`"entries" must contain between 1 and ${MAX_EXTRACT_ENTRY_PATTERNS} patterns.`);
    }
    entries = parsed.entries.map((item, idx) => validateEntryFilterPattern(item, idx, refuse));
  }
  return {
    ...(password !== undefined ? { password } : {}),
    ...(entries !== undefined ? { entries } : {}),
  };
}

function gzipExtraFlags(level: number): number {
  if (level >= 9) return 2;
  if (level <= 1) return 4;
  return 0;
}

function buildGzipMember(rawDeflate: Buffer, uncompressed: Uint8Array, level: number): Buffer {
  const header = Buffer.alloc(GZIP_HEADER_BYTES);
  header[0] = 0x1f;
  header[1] = 0x8b;
  header[2] = 8;
  header[8] = gzipExtraFlags(level);
  header[9] = 3;
  const trailer = Buffer.alloc(GZIP_TRAILER_BYTES);
  trailer.writeUInt32LE(zlib.crc32(uncompressed), 0);
  trailer.writeUInt32LE(uncompressed.length % UINT32_MODULUS, 4);
  return Buffer.concat([header, rawDeflate, trailer]);
}

async function gzipTarFast(tar: Buffer, level: number, signal?: AbortSignal): Promise<Buffer> {
  if (tar.length > LIBDEFLATE_GZIP_MIN_BYTES && getLibdeflateGzipPath() !== null) {
    try {
      const deflated = await deflateRawWithLibdeflate(tar, level, { signal });
      return buildGzipMember(deflated, tar, level);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!(err instanceof NativeDeflateError)) throw err;
    }
  }
  return gzipInBlocks(tar, level, signal);
}

/** Creates an archive in ZIP, 7z, TAR, TAR.GZ, TAR.BZ2, TAR.ZST, or TAR.XZ with optional password & compressionLevel. */
export async function runArchiveCreateTool(
  files: ReadonlyArray<{ name: string; buffer: Buffer }>,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const format = options.format ?? DEFAULT_ARCHIVE_FORMAT;
  const level = options.compressionLevel ?? ARCHIVE_COMPRESSION_LEVEL_DEFAULT;
  const entries = files.map((file) => ({ filename: file.name, buffer: file.buffer }));
  const filename = `archive.${format}`;
  const mimeType = ARCHIVE_MIME_TYPES[format] ?? getFormatByExtension(format)?.mimeType ?? 'application/octet-stream';

  if (format === 'zip') {
    const res = await createZipArchive(
      entries,
      { password: options.password, compressionLevel: level, signal },
      filename
    );
    return { filename, mimeType, buffer: res.buffer };
  }
  if (format === '7z') {
    const res = await create7zArchiveAsync(
      entries,
      { password: options.password, compressionLevel: level, signal },
      filename,
      { signal }
    );
    return { filename, mimeType, buffer: res.buffer };
  }

  const tar = createTarArchive(entries, {}, 'archive.tar').buffer;
  if (format === 'tar.gz') {
    return { filename, mimeType, buffer: await gzipTarFast(tar, level, signal) };
  }
  if (format === 'tar.bz2') {
    return { filename, mimeType, buffer: await compressBzip2Async(tar, { signal }) };
  }
  if (format === 'tar.zst') {
    const zstdLevel = ZSTD_LEVEL_BY_PRODUCT_LEVEL[level] ?? 3;
    return { filename, mimeType, buffer: await compressZstdNative(tar, { level: zstdLevel, signal }) };
  }
  if (format === 'tar.xz') {
    return { filename, mimeType, buffer: await compressXz(tar, { compressionLevel: level, signal }) };
  }
  return { filename, mimeType, buffer: tar };
}

/** Extracts entries from an archive under bounded limits with optional password and selective `entries` glob filtering. */
export async function runArchiveExtractTool(
  archive: { name: string; buffer: Buffer },
  options: WebToolOptions,
  limits: ArchiveExtractionLimits,
  signal?: AbortSignal
): Promise<{ filename: string; buffer: Buffer }[]> {
  const extracted = await extractGraphArchiveEntries(
    archive.name,
    archive.buffer,
    { password: options.password, entries: options.entries, signal },
    limits
  );
  if (options.entries && options.entries.length > 0) {
    return extracted.filter((entry) => matchArchiveGlob(entry.filename, options.entries));
  }
  return extracted;
}

function readOptionalRangedNumber(
  value: unknown,
  label: string,
  min: number,
  max: number,
  refuse: RefuseToolOptionsFn,
  integer = false
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    refuse(`"${label}" must be ${integer ? 'an integer ' : ''}between ${min} and ${max}.`);
  }
  return value;
}

function readOptionalPageNumberFormat(value: unknown, refuse: RefuseToolOptionsFn): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
    refuse('"format" must be a non-empty string up to 128 characters.');
  }
  if (CONTROL_CHAR_RE.test(value)) {
    refuse('"format" contains disallowed control characters.');
  }
  return value;
}

function readOptionalPdfColor(value: unknown, refuse: RefuseToolOptionsFn): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !PDF_COLOR_RE.test(value)) {
    refuse('"color" must be a #rgb, #rrggbb, or rgb(r,g,b) color.');
  }
  return value;
}

function withPdfAccessFields(
  access: { password?: string; confirmEditRights: boolean }
): { password?: string; confirmEditRights?: boolean } {
  const out: { password?: string; confirmEditRights?: boolean } = {};
  if (access.password !== undefined) out.password = access.password;
  if (access.confirmEditRights) out.confirmEditRights = true;
  return out;
}

/** Validates options for `/api/tools/page-numbers`. */
export function pageNumbersOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  pageSpecOf: PageSpecParserFn,
  refuse: RefuseToolOptionsFn
): WebToolOptions {
  if (
    target.position !== undefined &&
    (typeof target.position !== 'string' || !PDF_PAGE_NUMBER_POSITIONS.has(target.position as PdfPageNumberPosition))
  ) {
    refuse(`"position" must be one of ${[...PDF_PAGE_NUMBER_POSITIONS].join(', ')}.`);
  }
  const format = readOptionalPageNumberFormat(target.format, refuse);
  const startNumber = readOptionalRangedNumber(target.startNumber, 'startNumber', -999_999, 999_999, refuse, true);
  const fontSize = readOptionalRangedNumber(target.fontSize, 'fontSize', 6, 72, refuse);
  const margin = readOptionalRangedNumber(target.margin, 'margin', 0, 400, refuse);
  const color = readOptionalPdfColor(target.color, refuse);
  const pages = pageSpecOf(target.pages, 'pageNumbers.pages');
  const accessFields = withPdfAccessFields(access);

  const pageNumbers: PdfPageNumberOptions & { password?: string; confirmEditRights?: boolean } = { ...accessFields };
  if (target.position !== undefined) pageNumbers.position = target.position as PdfPageNumberPosition;
  if (format !== undefined) pageNumbers.format = format;
  if (startNumber !== undefined) pageNumbers.startNumber = startNumber;
  if (fontSize !== undefined) pageNumbers.fontSize = fontSize;
  if (margin !== undefined) pageNumbers.margin = margin;
  if (color !== undefined) pageNumbers.color = color;
  if (pages !== undefined) pageNumbers.pages = pages;

  return { pageNumbers, ...accessFields };
}

function readOptionalFiniteNumber(value: unknown, label: string, refuse: RefuseToolOptionsFn): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    refuse(`"${label}" must be a finite number.`);
  }
  return value;
}

function parseCropMargins(
  target: Record<string, unknown>,
  refuse: RefuseToolOptionsFn
): Pick<PdfCropOptions, 'top' | 'right' | 'bottom' | 'left'> | null {
  const margins: Pick<PdfCropOptions, 'top' | 'right' | 'bottom' | 'left'> = {};
  let any = false;
  for (const key of ['top', 'right', 'bottom', 'left'] as const) {
    const val = readOptionalFiniteNumber(target[key], key, refuse);
    if (val === undefined) continue;
    if (val < 0) refuse('Crop margins must be non-negative.');
    margins[key] = val;
    any = true;
  }
  return any ? margins : null;
}

function parseCropBox(
  target: Record<string, unknown>,
  refuse: RefuseToolOptionsFn
): Pick<PdfCropOptions, 'x' | 'y' | 'width' | 'height'> | null {
  const x = readOptionalFiniteNumber(target.x, 'x', refuse);
  const y = readOptionalFiniteNumber(target.y, 'y', refuse);
  const width = readOptionalFiniteNumber(target.width, 'width', refuse);
  const height = readOptionalFiniteNumber(target.height, 'height', refuse);
  if (x === undefined && y === undefined && width === undefined && height === undefined) return null;
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    refuse('Explicit crop box requires x, y, width, and height.');
  }
  if (width <= 0 || height <= 0) {
    refuse('Crop box "width" and "height" must be greater than 0.');
  }
  return { x, y, width, height };
}

/** Validates options for `/api/tools/crop-pdf`. */
export function cropPdfOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  pageSpecOf: PageSpecParserFn,
  refuse: RefuseToolOptionsFn
): WebToolOptions {
  const margins = parseCropMargins(target, refuse);
  const box = parseCropBox(target, refuse);
  if (margins !== null && box !== null) {
    refuse('Specify either crop margins (top/right/bottom/left) or an explicit box (x/y/width/height), not both.');
  }
  if (margins === null && box === null) {
    refuse('Crop requires margins (top/right/bottom/left) or an explicit box (x/y/width/height).');
  }
  const pages = pageSpecOf(target.pages, 'cropPdf.pages');
  const accessFields = withPdfAccessFields(access);
  const cropPdfOpts: PdfCropOptions & { password?: string; confirmEditRights?: boolean } = {
    ...(margins ?? box ?? {}),
    ...accessFields,
  };
  if (pages !== undefined) cropPdfOpts.pages = pages;
  return { cropPdf: cropPdfOpts, ...accessFields };
}

/** Validates options for `/api/tools/nup-pdf`. */
export function nupPdfOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  refuse: RefuseToolOptionsFn
): WebToolOptions {
  if (
    target.pagesPerSheet !== undefined &&
    (typeof target.pagesPerSheet !== 'number' || !VALID_NUP_COUNTS.has(target.pagesPerSheet))
  ) {
    refuse('"pagesPerSheet" must be 2, 4, 6, or 9.');
  }
  if (
    target.orientation !== undefined &&
    (typeof target.orientation !== 'string' || !VALID_NUP_ORIENTATIONS.has(target.orientation))
  ) {
    refuse('"orientation" must be "auto", "portrait", or "landscape".');
  }
  if (target.pageSize !== undefined && target.pageSize !== 'a4' && target.pageSize !== 'letter') {
    refuse('"pageSize" must be "a4" or "letter".');
  }
  if (
    target.margin !== undefined &&
    (typeof target.margin !== 'number' || !Number.isFinite(target.margin) || target.margin < 0 || target.margin > 200)
  ) {
    refuse('"margin" must be between 0 and 200.');
  }
  if (target.border !== undefined && typeof target.border !== 'boolean') {
    refuse('"border" must be a boolean.');
  }
  const nup: PdfNupOptions & { password?: string; confirmEditRights?: boolean } = {
    ...(target.pagesPerSheet !== undefined ? { pagesPerSheet: target.pagesPerSheet as PdfNupCount } : {}),
    ...(target.orientation !== undefined ? { orientation: target.orientation as PdfNupOrientation } : {}),
    ...(target.pageSize !== undefined ? { pageSize: target.pageSize as PdfNupPageSize } : {}),
    ...(typeof target.margin === 'number' ? { margin: target.margin } : {}),
    ...(typeof target.border === 'boolean' ? { border: target.border } : {}),
    ...(access.password !== undefined ? { password: access.password } : {}),
    ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
  };
  return {
    nup,
    ...(access.password !== undefined ? { password: access.password } : {}),
    ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
  };
}

export async function runPageNumbersTool(
  pdf: Buffer,
  base: string,
  options: WebToolOptions,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const buffer = await stampPdfPageNumbers(pdf, options.pageNumbers ?? {}, access);
  return { filename: `${base}-numbered.pdf`, mimeType: 'application/pdf', buffer };
}

export async function runRepairPdfTool(
  pdf: Buffer,
  base: string,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const buffer = await repairPdf(pdf, access);
  return { filename: `${base}-repaired.pdf`, mimeType: 'application/pdf', buffer };
}

export async function runLinearizePdfTool(
  pdf: Buffer,
  base: string,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const buffer = await linearizePdf(pdf, access);
  return { filename: `${base}-linearized.pdf`, mimeType: 'application/pdf', buffer };
}

export async function runFlattenPdfTool(
  pdf: Buffer,
  base: string,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const buffer = await flattenPdf(pdf, access);
  return { filename: `${base}-flattened.pdf`, mimeType: 'application/pdf', buffer };
}

export async function runVerifyPdfSignatureTool(
  pdf: Buffer,
  signal?: AbortSignal
): Promise<PdfSignatureVerificationReport> {
  return verifyPdfSignatures(pdf, { signal });
}

export async function runCropPdfTool(
  pdf: Buffer,
  base: string,
  options: WebToolOptions,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const cropOpts = options.cropPdf;
  if (!cropOpts) {
    throw new ConversionFailedError('Crop options are missing.');
  }
  const buffer = await cropPdf(pdf, cropOpts, access);
  return { filename: `${base}-cropped.pdf`, mimeType: 'application/pdf', buffer };
}

export async function runNupPdfTool(
  pdf: Buffer,
  base: string,
  options: WebToolOptions,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const buffer = await imposeNupPdf(pdf, options.nup ?? {}, access);
  return { filename: `${base}-nup.pdf`, mimeType: 'application/pdf', buffer };
}
