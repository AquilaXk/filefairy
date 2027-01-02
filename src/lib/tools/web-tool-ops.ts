import fs from 'node:fs';
import path from 'node:path';
import type { PdfAccess } from '../conversions/pdf-access';
import { applyImageWatermark } from '../conversions/image-watermark';
import { applyVideoWatermark } from '../conversions/video-watermark';
import { redactPdf } from '../conversions/pdf-postprocess/redact';
import {
  MAX_CERTIFICATE_PEM_BYTES,
  MAX_P12_DECODED_BYTES,
  MAX_PASSPHRASE_CHARS,
  MAX_PRIVATE_KEY_PEM_BYTES,
  MAX_SIGN_METADATA_CHARS,
  MAX_VISIBLE_TEXT_CHARS,
  signPdf,
} from '../conversions/pdf-postprocess/sign';
import type { MetadataReport } from '../jobs/metadata/read';
import { MetadataFieldError } from '../jobs/metadata/errors';
import { ImageContainerError, stripImageMetadataBlocks } from '../jobs/metadata/image-blocks';
import { writeMetadata } from '../jobs/metadata/write';
import { MAX_SEGMENT_SECONDS, MIN_SEGMENT_SECONDS } from '../conversions/media-ffmpeg-packaging-args';
import { dispatchEngine } from '../queue/dispatch-engine';
import { thumbnailPlan } from '../queue/graph/thumbnail-node';
import { getFormatByExtension } from '../registry';
import { canonicalFormat } from '../format-aliases';
import {
  MAX_REDACT_OVERLAY_TEXT_LENGTH,
  MAX_REDACT_PATTERNS,
  MAX_REDACT_REGIONS,
  MAX_SIGN_TEXT_LENGTH,
} from '../api/contracts/pdf-operation-schemas';
import {
  PayloadLimitError,
  type ConversionOptions,
  type MediaPackagingOptions,
  type PdfRedactOptions,
  type PdfRedactRegion,
  type PdfSignOptions,
  type PdfWatermarkOptions,
} from '../types';
import { MAX_TOOL_OUTPUT_BYTES, type CropPosition, type MetadataEditsMap, type WebToolOptions } from './tool-names';

export const MEDIA_PACKAGE_INPUT_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'webm',
  'mov',
  'mkv',
  'avi',
  'm4v',
  'mp3',
  'aac',
  'wav',
  'flac',
  'm4a',
  'ogg',
  'opus',
]);

/** Raster pictures that the resize and center-crop tools take. */
export const IMAGE_UTILITY_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'tiff',
  'tif',
  'bmp',
  'gif',
  'avif',
]);

/** Picture containers whose EXIF and other embedded metadata the remove-metadata tool strips. */
export const REMOVE_EXIF_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'avif']);

export const TRIM_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', 'flv', 'wmv']);
const X26X_TRIM_CONTAINERS: ReadonlySet<string> = new Set(['mp4', 'mov', 'mkv', 'm4v']);
export const TRIM_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['mp3', 'aac', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'wma', 'aiff']);
export const EXTRACT_AUDIO_INPUT_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TRIM_VIDEO_EXTENSIONS,
  ...TRIM_AUDIO_EXTENSIONS,
]);
export const EXTRACT_AUDIO_FORMATS: ReadonlySet<string> = new Set(['aac', 'aiff', 'flac', 'm4a', 'mp3', 'ogg', 'opus', 'wav', 'wma']);

const MAX_IMAGE_TOOL_SIDE = 32_767;
const VALID_RESIZE_FITS: ReadonlySet<string> = new Set(['cover', 'contain', 'fill', 'inside', 'outside']);
const VALID_CROP_POSITIONS: ReadonlySet<string> = new Set([
  'center',
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
  'entropy',
  'attention',
]);
const RESIZE_FIT_ALIASES: Readonly<Record<string, 'cover' | 'contain' | 'fill' | 'inside' | 'outside'>> = {
  max: 'inside',
  crop: 'cover',
  scale: 'fill',
};
const TRIM_TIME_RE = /^(?:\d+(?:\.\d+)?(?:s|ms|us)?|\d+:[0-5]\d(?::[0-5]\d)?(?:\.\d+)?)$/;
const MAX_TRIM_TEXT_CHARS = 64;

const VALID_PACKAGING_FORMATS: ReadonlySet<string> = new Set(['hls', 'dash']);
const VALID_PACKAGING_SEGMENTS: ReadonlySet<string> = new Set(['ts', 'fmp4']);
const VALID_PACKAGING_VIDEO_CODECS: ReadonlySet<string> = new Set(['h264', 'hevc', 'vp9', 'av1']);
const VALID_PACKAGING_AUDIO_CODECS: ReadonlySet<string> = new Set(['aac', 'opus']);
const EDITABLE_METADATA_KEYS = ['Title', 'Author', 'Subject', 'Keywords', 'Artist', 'Copyright', 'Description'] as const;
const IMAGE_METADATA_EXTS: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff']);
const MEDIA_METADATA_EXTS: ReadonlySet<string> = new Set(['mp4', 'mp3']);
const PDF_PREFILL_KEYS = ['Title', 'Author', 'Subject', 'Keywords'] as const;
const IMAGE_PREFILL_KEYS = ['Artist', 'Copyright', 'Description'] as const;
const MEDIA_PREFILL_KEYS = ['Title', 'Artist', 'Copyright', 'Description'] as const;
const PDF_READ_GROUPS = ['PDF'] as const;
const IMAGE_READ_GROUPS = ['EXIF'] as const;
const MEDIA_READ_GROUPS = ['Media', 'ID3', 'QuickTime', 'Format'] as const;
const FALLBACK_READ_GROUPS = ['PDF', 'EXIF', 'Media', 'ID3', 'QuickTime', 'Format'] as const;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_SUBFILTERS: ReadonlySet<string> = new Set(['adbe.pkcs7.detached', 'ETSI.CAdES.detached']);
const VALID_DIGESTS: ReadonlySet<string> = new Set(['sha256', 'sha384', 'sha512']);
const VALID_REDACT_PRESETS: ReadonlySet<string> = new Set(['pii', 'strict']);
const VALID_REDACT_MODES: ReadonlySet<string> = new Set(['auto', 'stream', 'rasterize']);
const VALID_THUMBNAIL_FORMATS: ReadonlySet<string> = new Set(['png', 'jpg', 'webp']);
const VALID_THUMBNAIL_FITS: ReadonlySet<string> = new Set(['cover', 'contain', 'fill', 'inside', 'outside']);
const VALID_FRAME_TIME_RE = /^(?:\d+(?:\.\d+)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;
const FORBIDDEN_META_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const DATA_URI_IMAGE_PREFIX_RE = /^data:image\/(png|jpeg|jpg);base64,/i;
const ANY_DATA_URI_RE = /^data:/i;
const PDF_COLOR_RE = /^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})|rgb\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*\))$/;

const MAX_P12_BASE64_CHARS = Math.ceil(MAX_P12_DECODED_BYTES / 3) * 4 + 8;
const MAX_WATERMARK_IMAGE_BASE64_CHARS = 7_200_000;
const MAX_REDACT_PATTERN_CHARS = MAX_SIGN_TEXT_LENGTH;
const MIN_REDACT_DPI = 150;
const MAX_REDACT_DPI = 300;
const MAX_COORDINATE_VALUE = 100_000;
const MIN_SIGN_FONT_SIZE = 4;
const MAX_SIGN_FONT_SIZE = 72;
const MAX_METADATA_FIELDS = 64;
const MAX_METADATA_ARRAY_ITEMS = 64;
const MAX_METADATA_KEY_CHARS = 128;
const MAX_METADATA_VALUE_CHARS = 8192;

export type RefuseOptionsFn = (message: string) => never;
export type PageSpecFn = (value: unknown, label: string) => string | undefined;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseWatermarkImageFields(
  target: Record<string, unknown>,
  refuse: RefuseOptionsFn
): Pick<NonNullable<WebToolOptions['watermark']>, 'type' | 'image' | 'imageType' | 'scale'> {
  const rawType = target.type;
  if (rawType !== undefined && rawType !== 'text' && rawType !== 'image') {
    refuse('"watermark.type" must be "text" or "image".');
  }

  let scale: number | undefined;
  if (target.scale !== undefined) {
    if (typeof target.scale !== 'number' || !Number.isFinite(target.scale) || target.scale < 0.01 || target.scale > 10) {
      refuse('"watermark.scale" must be between 0.01 and 10.');
    }
    scale = target.scale;
  }

  let imageType: 'png' | 'jpeg' | undefined;
  if (target.imageType !== undefined) {
    if (target.imageType !== 'png' && target.imageType !== 'jpeg') {
      refuse('"watermark.imageType" must be "png" or "jpeg".');
    }
    imageType = target.imageType;
  }

  let image: string | undefined;
  if (target.image !== undefined) {
    if (typeof target.image !== 'string' || target.image.length === 0) {
      refuse('"watermark.image" must be a non-empty base64 string or PNG/JPEG data URL.');
    }
    if (target.image.length > MAX_WATERMARK_IMAGE_BASE64_CHARS) {
      refuse('Watermark image exceeds maximum size (5 MiB).');
    }
    if (ANY_DATA_URI_RE.test(target.image) && !DATA_URI_IMAGE_PREFIX_RE.test(target.image)) {
      refuse('Watermark image data URL must be image/png or image/jpeg.');
    }
    image = target.image;
  }

  const effectiveType: 'text' | 'image' | undefined = rawType ?? (image ? 'image' : undefined);
  if (effectiveType === 'image' && !image) {
    refuse('Image watermark mode requires a PNG or JPEG image.');
  }

  return {
    ...(effectiveType ? { type: effectiveType } : {}),
    ...(image ? { image } : {}),
    ...(imageType ? { imageType } : {}),
    ...(scale !== undefined ? { scale } : {}),
  };
}

function readBoundedOptionalString(
  value: unknown,
  label: string,
  maxChars: number,
  refuse: RefuseOptionsFn
): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') refuse(`"${label}" must be a string.`);
  if (value.length > maxChars) refuse(`"${label}" exceeds maximum length (${maxChars} characters).`);
  if (CONTROL_CHAR_RE.test(value)) refuse(`"${label}" contains disallowed control characters.`);
  return value;
}

function readBoundedOptionalColor(
  value: unknown,
  label: string,
  refuse: RefuseOptionsFn
): string | undefined {
  const color = readBoundedOptionalString(value, label, 32, refuse);
  if (color === undefined) return undefined;
  if (!PDF_COLOR_RE.test(color)) {
    refuse(`"${label}" must be a #rgb, #rrggbb, or rgb(r,g,b) color.`);
  }
  return color;
}

function readOptionalFiniteBound(
  value: unknown,
  label: string,
  min: number,
  max: number,
  exclusiveMin: boolean,
  refuse: RefuseOptionsFn
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    refuse(`"${label}" must be a finite number.`);
  }
  if ((exclusiveMin ? value <= min : value < min) || value > max) {
    refuse(`"${label}" must be ${exclusiveMin ? `> ${min}` : `>= ${min}`} and <= ${max}.`);
  }
  return value;
}

function parseVisibleSignBox(raw: unknown, refuse: RefuseOptionsFn): PdfSignOptions['visible'] {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) refuse('"sign.visible" must be an object.');
  let page: number | undefined;
  if (raw.page !== undefined) {
    if (typeof raw.page !== 'number' || !Number.isInteger(raw.page) || raw.page < 1 || raw.page > MAX_COORDINATE_VALUE) {
      refuse(`"sign.visible.page" must be an integer between 1 and ${MAX_COORDINATE_VALUE}.`);
    }
    page = raw.page;
  }
  const x = readOptionalFiniteBound(raw.x, 'sign.visible.x', 0, MAX_COORDINATE_VALUE, false, refuse);
  const y = readOptionalFiniteBound(raw.y, 'sign.visible.y', 0, MAX_COORDINATE_VALUE, false, refuse);
  const width = readOptionalFiniteBound(raw.width, 'sign.visible.width', 0, MAX_COORDINATE_VALUE, true, refuse);
  const height = readOptionalFiniteBound(raw.height, 'sign.visible.height', 0, MAX_COORDINATE_VALUE, true, refuse);
  const text = readBoundedOptionalString(raw.text, 'sign.visible.text', MAX_VISIBLE_TEXT_CHARS, refuse);
  const fontSize = readOptionalFiniteBound(
    raw.fontSize,
    'sign.visible.fontSize',
    MIN_SIGN_FONT_SIZE,
    MAX_SIGN_FONT_SIZE,
    false,
    refuse
  );
  const borderColor = readBoundedOptionalColor(raw.borderColor, 'sign.visible.borderColor', refuse);
  const backgroundColor = readBoundedOptionalColor(raw.backgroundColor, 'sign.visible.backgroundColor', refuse);
  return {
    ...(page !== undefined ? { page } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(text ? { text } : {}),
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(borderColor ? { borderColor } : {}),
    ...(backgroundColor ? { backgroundColor } : {}),
  };
}

const nonEmptyTrimmed = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function parseSignCredentials(
  target: Record<string, unknown>,
  refuse: RefuseOptionsFn
): Pick<PdfSignOptions, 'p12Base64' | 'certificatePem' | 'privateKeyPem' | 'passphrase'> {
  const p12Base64 = nonEmptyTrimmed(target.p12Base64);
  const certificatePem = nonEmptyTrimmed(target.certificatePem);
  const privateKeyPem = nonEmptyTrimmed(target.privateKeyPem);

  if (p12Base64 && (certificatePem || privateKeyPem)) {
    refuse('Provide either PKCS#12 (.p12) or PEM certificate + private key, not both.');
  }
  if (!p12Base64 && (!certificatePem || !privateKeyPem)) {
    refuse('Signing requires either a PKCS#12 file or both a PEM certificate and private key.');
  }
  if (p12Base64 && p12Base64.length > MAX_P12_BASE64_CHARS) refuse('PKCS#12 container exceeds 256 KiB limit.');
  if (certificatePem && certificatePem.length > MAX_CERTIFICATE_PEM_BYTES) refuse('PEM certificate exceeds 128 KiB limit.');
  if (privateKeyPem && privateKeyPem.length > MAX_PRIVATE_KEY_PEM_BYTES) refuse('PEM private key exceeds 64 KiB limit.');

  const passphrase =
    typeof target.passphrase === 'string' && target.passphrase.length > 0
      ? target.passphrase.slice(0, MAX_PASSPHRASE_CHARS + 1)
      : undefined;
  if (passphrase && passphrase.length > MAX_PASSPHRASE_CHARS) {
    refuse(`"passphrase" exceeds ${MAX_PASSPHRASE_CHARS} characters.`);
  }

  return {
    ...(p12Base64 ? { p12Base64 } : { certificatePem, privateKeyPem }),
    ...(passphrase ? { passphrase } : {}),
  };
}

export function signPdfOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  refuse: RefuseOptionsFn
): WebToolOptions {
  const credentials = parseSignCredentials(target, refuse);
  const subFilter = target.subFilter;
  if (subFilter !== undefined && (typeof subFilter !== 'string' || !VALID_SUBFILTERS.has(subFilter))) {
    refuse('Invalid signature subFilter.');
  }
  const digestAlgorithm = target.digestAlgorithm;
  if (digestAlgorithm !== undefined && (typeof digestAlgorithm !== 'string' || !VALID_DIGESTS.has(digestAlgorithm))) {
    refuse('Invalid signature digestAlgorithm.');
  }
  const visible = parseVisibleSignBox(target.visible, refuse);

  return {
    sign: {
      ...credentials,
      ...(subFilter ? { subFilter: subFilter as PdfSignOptions['subFilter'] } : {}),
      ...(digestAlgorithm ? { digestAlgorithm: digestAlgorithm as PdfSignOptions['digestAlgorithm'] } : {}),
      reason: readBoundedOptionalString(target.reason, 'sign.reason', MAX_SIGN_METADATA_CHARS, refuse),
      location: readBoundedOptionalString(target.location, 'sign.location', MAX_SIGN_METADATA_CHARS, refuse),
      contactInfo: readBoundedOptionalString(target.contactInfo, 'sign.contactInfo', MAX_SIGN_METADATA_CHARS, refuse),
      name: readBoundedOptionalString(target.name, 'sign.name', MAX_SIGN_METADATA_CHARS, refuse),
      ...(visible ? { visible } : {}),
      ...(access.password !== undefined ? { password: access.password } : {}),
      ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
    },
    password: access.password,
    confirmEditRights: access.confirmEditRights,
  };
}

function parseRedactRegions(raw: unknown, refuse: RefuseOptionsFn): PdfRedactRegion[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_REDACT_REGIONS) {
    refuse(`"redact.regions" must be an array of at most ${MAX_REDACT_REGIONS} boxes.`);
  }
  return raw.map((item, idx) => {
    if (!isPlainRecord(item)) refuse(`"redact.regions[${idx}]" must be an object.`);
    const { page, x, y, width, height } = item;
    if (
      typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_COORDINATE_VALUE ||
      typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > MAX_COORDINATE_VALUE ||
      typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > MAX_COORDINATE_VALUE ||
      typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || width > MAX_COORDINATE_VALUE ||
      typeof height !== 'number' || !Number.isFinite(height) || height <= 0 || height > MAX_COORDINATE_VALUE
    ) {
      refuse(`"redact.regions[${idx}]" requires valid page, x, y, width, and height.`);
    }
    return { page, x, y, width, height };
  });
}

function parseRedactPatterns(raw: unknown, refuse: RefuseOptionsFn): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_REDACT_PATTERNS) {
    refuse(`"redact.patterns" must be an array of at most ${MAX_REDACT_PATTERNS} patterns.`);
  }
  return raw
    .map((item, idx) => {
      if (typeof item !== 'string') refuse(`"redact.patterns[${idx}]" must be a string.`);
      if (item.length > MAX_REDACT_PATTERN_CHARS) refuse(`"redact.patterns[${idx}]" is too long.`);
      return item.trim();
    })
    .filter(Boolean);
}

function parseOptionalEnum<T extends string>(
  raw: unknown,
  valid: ReadonlySet<string>,
  message: string,
  refuse: RefuseOptionsFn,
  allowEmpty = false
): T | undefined {
  if (raw === undefined || (allowEmpty && raw === '')) return undefined;
  if (typeof raw !== 'string' || !valid.has(raw)) refuse(message);
  return raw as T;
}

function parseRedactDpi(raw: unknown, refuse: RefuseOptionsFn): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_REDACT_DPI || raw > MAX_REDACT_DPI) {
    refuse(`"redact.dpi" must be an integer between ${MIN_REDACT_DPI} and ${MAX_REDACT_DPI}.`);
  }
  return raw;
}

function parseOptionalBoolean(raw: unknown, label: string, refuse: RefuseOptionsFn): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') refuse(`"${label}" must be a boolean.`);
  return raw;
}

export function redactPdfOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  pageSpec: PageSpecFn,
  refuse: RefuseOptionsFn
): WebToolOptions {
  const patterns = parseRedactPatterns(target.patterns, refuse);
  const preset = parseOptionalEnum<NonNullable<PdfRedactOptions['preset']>>(
    target.preset,
    VALID_REDACT_PRESETS,
    '"redact.preset" must be "pii" or "strict".',
    refuse,
    true
  );
  const mode = parseOptionalEnum<NonNullable<PdfRedactOptions['mode']>>(
    target.mode,
    VALID_REDACT_MODES,
    '"redact.mode" must be "auto", "stream", or "rasterize".',
    refuse
  );
  const dpi = parseRedactDpi(target.dpi, refuse);
  const caseSensitive = parseOptionalBoolean(target.caseSensitive, 'redact.caseSensitive', refuse);
  const stripMetadata = parseOptionalBoolean(target.stripMetadata, 'redact.stripMetadata', refuse);
  const regions = parseRedactRegions(target.regions, refuse);

  if ((!patterns || patterns.length === 0) && !preset && (!regions || regions.length === 0)) {
    refuse('Redaction requires at least one pattern, preset, or region.');
  }

  return {
    redact: {
      ...(patterns && patterns.length > 0 ? { patterns } : {}),
      ...(preset ? { preset } : {}),
      ...(regions && regions.length > 0 ? { regions } : {}),
      ...(caseSensitive !== undefined ? { caseSensitive } : {}),
      pages: pageSpec(target.pages, 'redact.pages'),
      color: readBoundedOptionalColor(target.color, 'redact.color', refuse),
      overlayText: readBoundedOptionalString(target.overlayText, 'redact.overlayText', MAX_REDACT_OVERLAY_TEXT_LENGTH, refuse),
      ...(stripMetadata !== undefined ? { stripMetadata } : {}),
      ...(mode ? { mode } : {}),
      ...(dpi !== undefined ? { dpi } : {}),
      ...(access.password !== undefined ? { password: access.password } : {}),
      ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
    },
    password: access.password,
    confirmEditRights: access.confirmEditRights,
  };
}

function pickMetadataSetTarget(target: Record<string, unknown>): Record<string, unknown> {
  if (isPlainRecord(target.set)) return target.set;
  if (isPlainRecord(target.fields)) return target.fields;
  return target;
}

export function editMetadataOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  refuse: RefuseOptionsFn
): WebToolOptions {
  const rawSet = pickMetadataSetTarget(target);
  const entries = Object.entries(rawSet).filter(([key]) => key !== 'password' && key !== 'confirmEditRights');
  if (entries.length === 0) {
    refuse('Provide at least one metadata field to update.');
  }
  if (entries.length > MAX_METADATA_FIELDS) {
    refuse(`At most ${MAX_METADATA_FIELDS} metadata fields can be set at once.`);
  }

  const sanitized: MetadataEditsMap = {};
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_METADATA_KEY_CHARS || FORBIDDEN_META_KEYS.has(key)) {
      refuse(`Invalid metadata field key "${key}".`);
    }
    if (value === null) {
      sanitized[key] = null;
    } else if (typeof value === 'string') {
      if (value.length > MAX_METADATA_VALUE_CHARS) refuse(`Metadata field "${key}" is too long.`);
      sanitized[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      sanitized[key] = value;
    } else if (Array.isArray(value)) {
      if (value.length > MAX_METADATA_ARRAY_ITEMS) {
        refuse(`Metadata field "${key}" exceeds maximum of ${MAX_METADATA_ARRAY_ITEMS} items.`);
      }
      if (!value.every((item) => typeof item === 'string' && item.length <= MAX_METADATA_VALUE_CHARS)) {
        refuse(`Unsupported metadata value for "${key}".`);
      }
      sanitized[key] = value;
    } else {
      refuse(`Unsupported metadata value for "${key}".`);
    }
  }

  return {
    metadata: {
      set: sanitized,
      ...(access.password !== undefined ? { password: access.password } : {}),
      ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
    },
    password: access.password,
    confirmEditRights: access.confirmEditRights,
  };
}

export function createThumbnailOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const format = target.format ?? 'png';
  if (typeof format !== 'string' || !VALID_THUMBNAIL_FORMATS.has(format)) {
    refuse('"thumbnail.format" must be "png", "jpg", or "webp".');
  }
  const fit = target.fit ?? 'inside';
  if (typeof fit !== 'string' || !VALID_THUMBNAIL_FITS.has(fit)) {
    refuse('"thumbnail.fit" must be cover, contain, fill, inside, or outside.');
  }

  const result: NonNullable<WebToolOptions['thumbnail']> = {
    format: format as 'png' | 'jpg' | 'webp',
    fit: fit as NonNullable<WebToolOptions['thumbnail']>['fit'],
  };

  for (const edge of ['width', 'height'] as const) {
    if (target[edge] !== undefined) {
      const val = target[edge];
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 16 || val > 4096) {
        refuse(`"thumbnail.${edge}" must be an integer between 16 and 4096.`);
      }
      result[edge] = val;
    }
  }

  if (target.page !== undefined) {
    if (typeof target.page !== 'number' || !Number.isInteger(target.page) || target.page < 1 || target.page > 10_000) {
      refuse('"thumbnail.page" must be a positive integer.');
    }
    result.page = target.page;
  }

  if (target.at !== undefined && target.at !== '') {
    if (typeof target.at !== 'string' || !VALID_FRAME_TIME_RE.test(target.at.trim())) {
      refuse('"thumbnail.at" must be seconds (e.g. "3" or "1.5") or HH:MM:SS.');
    }
    result.at = target.at.trim();
  }

  return { thumbnail: result };
}

export async function runSignPdfTool(
  buffer: Buffer,
  base: string,
  options: WebToolOptions,
  access: PdfAccess,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  if (!options.sign) throw new Error('Signing credentials are required.');
  const { password: _password, confirmEditRights: _confirmEditRights, ...signOptions } = options.sign;
  const signed = await signPdf(buffer, signOptions as PdfSignOptions, access, { signal });
  return { filename: `${base}-signed.pdf`, mimeType: 'application/pdf', buffer: signed };
}

export async function runRedactPdfTool(
  buffer: Buffer,
  base: string,
  options: WebToolOptions,
  access: PdfAccess,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  if (!options.redact) throw new Error('Redaction options are required.');
  const { password: _password, confirmEditRights: _confirmEditRights, ...redactOptions } = options.redact;
  const redacted = await redactPdf(buffer, redactOptions as PdfRedactOptions, access, { signal });
  return { filename: `${base}-redacted.pdf`, mimeType: 'application/pdf', buffer: redacted };
}

function metadataValuesEqual(a: MetadataEditsMap[string], b: MetadataEditsMap[string]): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => item === b[idx]);
  }
  return a === b;
}

type ExistingKeyMatch =
  | { found: true; value: MetadataEditsMap[string] }
  | { found: false };

function existingKeyMatch(
  edits: MetadataEditsMap,
  match: (key: string) => boolean
): ExistingKeyMatch {
  for (const [key, value] of Object.entries(edits)) {
    if (match(key)) return { found: true, value };
  }
  return { found: false };
}

function unprefixedLowerKey(key: string): string {
  const colon = key.indexOf(':');
  return (colon < 0 ? key : key.slice(colon + 1)).trim().toLowerCase();
}

interface MetadataAliasRule {
  targetKey: string;
  matchCanonical: (key: string) => boolean;
}

function metadataAliasRuleOf(ext: string, key: string): MetadataAliasRule | undefined {
  if (IMAGE_METADATA_EXTS.has(ext)) {
    if (key === 'Description') {
      return { targetKey: 'EXIF:ImageDescription', matchCanonical: (k) => k === 'ImageDescription' || k === 'EXIF:ImageDescription' };
    }
    if (key === 'Author') {
      return { targetKey: 'EXIF:Artist', matchCanonical: (k) => k === 'Artist' || k === 'EXIF:Artist' };
    }
    return undefined;
  }
  if (ext === 'pdf') {
    if (key === 'Description') {
      return { targetKey: 'Subject', matchCanonical: (k) => k === 'Subject' || k === 'PDF:Subject' };
    }
    if (key === 'Artist') {
      return { targetKey: 'Author', matchCanonical: (k) => k === 'Author' || k === 'PDF:Author' };
    }
    return undefined;
  }
  if (MEDIA_METADATA_EXTS.has(ext) && key.toLowerCase() === 'author') {
    return { targetKey: 'Artist', matchCanonical: (k) => unprefixedLowerKey(k) === 'artist' };
  }
  return undefined;
}

/**
 * Translates unprefixed web-tool form keys to the format-native writable fields so `/edit-metadata`
 * round-trips cleanly across PDF, EXIF image containers (including files with existing XMP), and MP3/MP4.
 * Explicit prefixed keys (`XMP:*`, `EXIF:*`, `PDF:*`, `ID3:*`) pass through unchanged.
 */
export function normalizeWebToolMetadataEdits(filename: string, edits: MetadataEditsMap): MetadataEditsMap {
  const ext = path.extname(filename).replace(/^\./, '').toLowerCase();
  const normalized: MetadataEditsMap = {};

  for (const [key, value] of Object.entries(edits)) {
    const rule = key.includes(':') ? undefined : metadataAliasRuleOf(ext, key);
    if (rule) {
      const existing = existingKeyMatch(edits, rule.matchCanonical);
      if (existing.found) {
        if (metadataValuesEqual(existing.value, value)) continue;
        throw new MetadataFieldError(
          `Conflicting metadata fields: "${key}" maps to "${rule.targetKey}", which already has a different value.`
        );
      }
      if (Object.hasOwn(normalized, rule.targetKey)) {
        if (metadataValuesEqual(normalized[rule.targetKey], value)) continue;
        throw new MetadataFieldError(
          `Conflicting metadata fields: "${key}" maps to "${rule.targetKey}", which already has a different value.`
        );
      }
      normalized[rule.targetKey] = value;
      continue;
    }
    normalized[key] = value;
  }

  return normalized;
}

/** Reads a tool conversion result into memory under `MAX_TOOL_OUTPUT_BYTES` and removes any temporary output file. */
async function readToolOutputBuffer(result: { buffer: Buffer; filePath?: string }): Promise<Buffer> {
  try {
    if (result.buffer.length > 0) {
      if (result.buffer.length > MAX_TOOL_OUTPUT_BYTES) {
        throw new PayloadLimitError(
          `The result is larger than the ${MAX_TOOL_OUTPUT_BYTES / (1024 * 1024)} MiB one answer carries.`
        );
      }
      return result.buffer;
    }
    if (result.filePath) {
      const stat = await fs.promises.stat(result.filePath);
      if (stat.size > MAX_TOOL_OUTPUT_BYTES) {
        throw new PayloadLimitError(
          `The result is larger than the ${MAX_TOOL_OUTPUT_BYTES / (1024 * 1024)} MiB one answer carries.`
        );
      }
      return await fs.promises.readFile(result.filePath);
    }
    return result.buffer;
  } finally {
    if (result.filePath) {
      await fs.promises.rm(result.filePath, { force: true }).catch(() => undefined);
    }
  }
}

export async function runEditMetadataTool(
  buffer: Buffer,
  filename: string,
  options: WebToolOptions,
  access: PdfAccess,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const edits = options.metadata?.set;
  if (!edits || Object.keys(edits).length === 0) throw new Error('Metadata fields are required.');
  const effectiveAccess = signal && !access.signal ? { ...access, signal } : access;
  const written = await writeMetadata(buffer, filename, normalizeWebToolMetadataEdits(filename, edits), effectiveAccess);
  return { filename: written.filename, mimeType: written.mimeType, buffer: written.buffer };
}

export async function runCreateThumbnailTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'thumbnail';
  const thumbOpts = options.thumbnail ?? {};
  const targetFormat = thumbOpts.format ?? 'png';
  const controller = signal ? null : new AbortController();
  const effectiveSignal = signal ?? controller!.signal;
  const plan = thumbnailPlan(
    {
      width: thumbOpts.width,
      height: thumbOpts.height,
      fit: thumbOpts.fit,
      page: thumbOpts.page,
      at: thumbOpts.at ? [thumbOpts.at] : undefined,
    },
    dispatchEngine,
    effectiveSignal
  );

  const prepared = await plan.prepare({ payload: buffer, srcExt, name: filename });
  const outName = `${base}-thumbnail.${targetFormat}`;
  try {
    const result = await dispatchEngine.convert(
      prepared.payload,
      prepared.srcExt,
      targetFormat,
      { ...prepared.options, signal },
      outName
    );
    const outBuf = await readToolOutputBuffer(result);
    const mimeType = getFormatByExtension(targetFormat)?.mimeType ?? 'image/png';
    return { filename: outName, mimeType, buffer: outBuf };
  } finally {
    if (prepared.tempFilePaths) {
      await Promise.allSettled(prepared.tempFilePaths.map((tempPath) => fs.promises.rm(tempPath, { force: true })));
    }
  }
}

export function reorderPagesOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  pageSpec: PageSpecFn,
  refuse: RefuseOptionsFn
): WebToolOptions {
  const order = pageSpec(target.order ?? target.pages, 'reorder.order');
  if (!order) {
    refuse('Provide a page order (for example, "3,1,2").');
  }
  return {
    reorder: {
      order,
      ...(access.confirmEditRights ? { confirmEditRights: true } : {}),
    },
    password: access.password,
    confirmEditRights: access.confirmEditRights,
  };
}

export function mediaPackageOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const format = target.format ?? 'hls';
  if (typeof format !== 'string' || !VALID_PACKAGING_FORMATS.has(format)) {
    refuse('"packaging.format" must be "hls" or "dash".');
  }
  const result: NonNullable<WebToolOptions['packaging']> = {
    format: format as 'hls' | 'dash',
  };
  if (target.segmentSeconds !== undefined) {
    if (
      typeof target.segmentSeconds !== 'number' ||
      !Number.isInteger(target.segmentSeconds) ||
      target.segmentSeconds < MIN_SEGMENT_SECONDS ||
      target.segmentSeconds > MAX_SEGMENT_SECONDS
    ) {
      refuse(`"packaging.segmentSeconds" must be an integer between ${MIN_SEGMENT_SECONDS} and ${MAX_SEGMENT_SECONDS}.`);
    }
    result.segmentSeconds = target.segmentSeconds;
  }
  if (target.segmentType !== undefined) {
    if (typeof target.segmentType !== 'string' || !VALID_PACKAGING_SEGMENTS.has(target.segmentType)) {
      refuse('"packaging.segmentType" must be "ts" or "fmp4".');
    }
    result.segmentType = format === 'dash' ? 'fmp4' : (target.segmentType as 'ts' | 'fmp4');
  }
  if (target.videoCodec !== undefined && target.videoCodec !== '') {
    if (typeof target.videoCodec !== 'string' || !VALID_PACKAGING_VIDEO_CODECS.has(target.videoCodec)) {
      refuse('"packaging.videoCodec" must be h264, hevc, vp9, or av1.');
    }
    result.videoCodec = target.videoCodec as NonNullable<WebToolOptions['packaging']>['videoCodec'];
  }
  if (target.audioCodec !== undefined && target.audioCodec !== '') {
    if (typeof target.audioCodec !== 'string' || !VALID_PACKAGING_AUDIO_CODECS.has(target.audioCodec)) {
      refuse('"packaging.audioCodec" must be aac or opus.');
    }
    result.audioCodec = target.audioCodec as NonNullable<WebToolOptions['packaging']>['audioCodec'];
  }
  return { packaging: result };
}

export async function runMediaPackageTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'package';
  const packaging: MediaPackagingOptions = {
    format: options.packaging?.format ?? 'hls',
    ...(options.packaging?.segmentSeconds !== undefined ? { segmentSeconds: options.packaging.segmentSeconds } : {}),
    ...(options.packaging?.segmentType !== undefined ? { segmentType: options.packaging.segmentType } : {}),
    ...(options.packaging?.videoCodec !== undefined ? { videoCodec: options.packaging.videoCodec } : {}),
    ...(options.packaging?.audioCodec !== undefined ? { audioCodec: options.packaging.audioCodec } : {}),
  };
  const outName = `${base}-${packaging.format}.zip`;
  const result = await dispatchEngine.convert(buffer, srcExt, packaging.format, { packaging, signal }, outName);
  const outBuf = await readToolOutputBuffer(result);
  return { filename: outName, mimeType: 'application/zip', buffer: outBuf };
}

export async function runImageWatermarkTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'image';
  const outBuf = await applyImageWatermark(buffer, srcExt, (options.watermark ?? {}) as PdfWatermarkOptions, signal);
  const mimeType = getFormatByExtension(srcExt)?.mimeType ?? 'application/octet-stream';
  return { filename: `${base}-watermarked.${srcExt}`, mimeType, buffer: outBuf };
}

export async function runVideoWatermarkTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'video';
  const outBuf = await applyVideoWatermark(buffer, srcExt, (options.watermark ?? {}) as PdfWatermarkOptions, { signal });
  const mimeType = getFormatByExtension(srcExt)?.mimeType ?? 'application/octet-stream';
  return { filename: `${base}-watermarked.${srcExt}`, mimeType, buffer: outBuf };
}

function parseToolImageSide(value: unknown, label: string, refuse: RefuseOptionsFn): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_IMAGE_TOOL_SIDE) {
    refuse(`"${label}" must be an integer between 1 and ${MAX_IMAGE_TOOL_SIDE}.`);
  }
  return value;
}

function parseResizeFit(value: unknown, refuse: RefuseOptionsFn): 'cover' | 'contain' | 'fill' | 'inside' | 'outside' {
  if (value === undefined || value === '') return 'inside';
  if (typeof value !== 'string') refuse('"resize.fit" must be cover, contain, fill, inside, or outside.');
  const mapped = RESIZE_FIT_ALIASES[value] ?? value;
  if (!VALID_RESIZE_FITS.has(mapped)) {
    refuse('"resize.fit" must be cover, contain, fill, inside, or outside.');
  }
  return mapped as 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
}

export function resizeImageOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const width = parseToolImageSide(target.width, 'resize.width', refuse);
  const height = parseToolImageSide(target.height, 'resize.height', refuse);
  if (width === undefined && height === undefined) {
    refuse('Provide a width or height to resize the image.');
  }
  const fit = parseResizeFit(target.fit, refuse);
  return { resize: { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), fit } };
}

function parseToolImageOffset(value: unknown, label: string, refuse: RefuseOptionsFn): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_IMAGE_TOOL_SIDE) {
    refuse(`"${label}" must be an integer between 0 and ${MAX_IMAGE_TOOL_SIDE}.`);
  }
  return value;
}

function parseCropPosition(value: unknown, refuse: RefuseOptionsFn): CropPosition | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !VALID_CROP_POSITIONS.has(value)) {
    refuse(`"crop.position" must be one of ${[...VALID_CROP_POSITIONS].join(', ')}.`);
  }
  return value as CropPosition;
}

export function cropImageOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const width = parseToolImageSide(target.width, 'crop.width', refuse);
  const height = parseToolImageSide(target.height, 'crop.height', refuse);
  if (width === undefined || height === undefined) {
    refuse('Provide both a width and a height to crop the image.');
  }
  const left = parseToolImageOffset(target.left, 'crop.left', refuse);
  const top = parseToolImageOffset(target.top, 'crop.top', refuse);
  if ((left !== undefined) !== (top !== undefined)) {
    refuse('Provide both "crop.left" and "crop.top" for explicit region cropping.');
  }
  const position = parseCropPosition(target.position, refuse);
  if (left !== undefined && position !== undefined) {
    refuse('"crop.position" cannot be combined with explicit "crop.left" and "crop.top" coordinates.');
  }
  return {
    crop: {
      width,
      height,
      ...(left !== undefined && top !== undefined ? { left, top } : {}),
      ...(position !== undefined ? { position } : {}),
    },
  };
}

function parseTrimBoundary(value: unknown, label: string, refuse: RefuseOptionsFn): string | number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) refuse(`"${label}" must be a non-negative finite number.`);
    return value;
  }
  if (typeof value !== 'string' || value.length > MAX_TRIM_TEXT_CHARS) {
    refuse(`"${label}" must be a timestamp such as 00:01:30 or a number of seconds.`);
  }
  const text = value.trim();
  if (text === '') return undefined;
  if (!TRIM_TIME_RE.test(text)) refuse(`"${label}" must be a timestamp such as 00:01:30 or a number of seconds.`);
  return text;
}

function parseTrimSeconds(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return value;
  const text = value.trim();
  if (text.endsWith('ms')) return Number(text.slice(0, -2)) / 1000;
  if (text.endsWith('us')) return Number(text.slice(0, -2)) / 1_000_000;
  if (text.endsWith('s')) return Number(text.slice(0, -1));
  if (!text.includes(':')) return Number(text);
  return text.split(':').map(Number).reduce((acc, part) => acc * 60 + part, 0);
}

export function trimMediaOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const start = parseTrimBoundary(target.start, 'trim.start', refuse);
  const end = parseTrimBoundary(target.end, 'trim.end', refuse);
  if (start === undefined && end === undefined) {
    refuse('Provide a start or end time to trim the media.');
  }
  const startSec = parseTrimSeconds(start);
  const endSec = parseTrimSeconds(end);
  if (startSec !== undefined && endSec !== undefined && Number.isFinite(startSec) && Number.isFinite(endSec) && endSec <= startSec) {
    refuse('"trim.end" must be greater than "trim.start".');
  }
  return { trim: { ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) } };
}

export function extractAudioOptionsOf(target: Record<string, unknown>, refuse: RefuseOptionsFn): WebToolOptions {
  const format = target.format ?? 'mp3';
  if (typeof format !== 'string' || !EXTRACT_AUDIO_FORMATS.has(format)) {
    refuse(`"extractAudio.format" must be one of ${[...EXTRACT_AUDIO_FORMATS].join(', ')}.`);
  }
  return { extractAudio: { format: format as NonNullable<WebToolOptions['extractAudio']>['format'] } };
}

export function removeExifOptionsOf(): WebToolOptions {
  return {};
}

async function convertToolBuffer(
  buffer: Buffer,
  srcExt: string,
  targetFormat: string,
  conversionOptions: ConversionOptions,
  outFilename: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const optionsWithSignal = signal ? { ...conversionOptions, signal } : conversionOptions;
  const result = await dispatchEngine.convert(buffer, srcExt, targetFormat, optionsWithSignal, outFilename);
  return readToolOutputBuffer(result);
}

function toolMimeType(ext: string): string {
  return getFormatByExtension(ext)?.mimeType ?? 'application/octet-stream';
}

export async function runResizeImageTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'image';
  const resize = options.resize ?? {};
  const outBuf = await convertToolBuffer(
    buffer,
    srcExt,
    canonicalFormat(srcExt),
    {
      ...(resize.width !== undefined ? { width: resize.width } : {}),
      ...(resize.height !== undefined ? { height: resize.height } : {}),
      fit: resize.fit ?? 'inside',
    },
    `${base}-resized.${srcExt}`,
    signal
  );
  return { filename: `${base}-resized.${srcExt}`, mimeType: toolMimeType(srcExt), buffer: outBuf };
}

export async function runCropImageTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'image';
  const crop = options.crop;
  if (!crop?.width || !crop.height) throw new Error('Crop dimensions are required.');
  const conversionOptions: ConversionOptions =
    crop.left !== undefined && crop.top !== undefined
      ? { crop: { left: crop.left, top: crop.top, width: crop.width, height: crop.height } }
      : {
          width: crop.width,
          height: crop.height,
          fit: 'cover',
          ...(crop.position !== undefined ? { position: crop.position } : {}),
        };
  const outBuf = await convertToolBuffer(
    buffer,
    srcExt,
    canonicalFormat(srcExt),
    conversionOptions,
    `${base}-cropped.${srcExt}`,
    signal
  );
  return { filename: `${base}-cropped.${srcExt}`, mimeType: toolMimeType(srcExt), buffer: outBuf };
}

const LOSSLESS_METADATA_STRIP_CONTAINERS: Readonly<Record<string, 'jpeg' | 'png' | 'webp'>> = {
  jpg: 'jpeg',
  jpeg: 'jpeg',
  png: 'png',
  webp: 'webp',
};

export async function runRemoveExifTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  signal?.throwIfAborted();
  const base = path.parse(filename).name || 'image';
  const canonical = canonicalFormat(srcExt);
  const losslessContainer = Object.hasOwn(LOSSLESS_METADATA_STRIP_CONTAINERS, canonical)
    ? LOSSLESS_METADATA_STRIP_CONTAINERS[canonical]
    : undefined;
  if (losslessContainer !== undefined) {
    try {
      const stripped = stripImageMetadataBlocks(buffer, losslessContainer);
      return { filename: `${base}-no-exif.${srcExt}`, mimeType: toolMimeType(srcExt), buffer: stripped };
    } catch (err) {
      if (!(err instanceof ImageContainerError)) throw err;
    }
  }
  const outBuf = await convertToolBuffer(
    buffer,
    srcExt,
    canonical,
    { stripMetadata: true },
    `${base}-no-exif.${srcExt}`,
    signal
  );
  return { filename: `${base}-no-exif.${srcExt}`, mimeType: toolMimeType(srcExt), buffer: outBuf };
}

export async function runTrimMediaTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'media';
  const trim = options.trim ?? {};
  const startSec = parseTrimSeconds(trim.start);
  const needsFrameAccurateReencode = startSec !== undefined && Number.isFinite(startSec) && startSec > 0;
  // Use the veryfast x264/x265 preset for non-zero video cuts that must re-encode for frame accuracy.
  // Keep video options unset when start is 0 so copy-safe containers take the lossless rewrap path.
  const conversionOptions: ConversionOptions = {
    trim: { ...(trim.start !== undefined ? { start: trim.start } : {}), ...(trim.end !== undefined ? { end: trim.end } : {}) },
    ...(needsFrameAccurateReencode && X26X_TRIM_CONTAINERS.has(srcExt) ? { video: { preset: 'veryfast' } } : {}),
  };
  const outBuf = await convertToolBuffer(
    buffer,
    srcExt,
    canonicalFormat(srcExt),
    conversionOptions,
    `${base}-trimmed.${srcExt}`,
    signal
  );
  return { filename: `${base}-trimmed.${srcExt}`, mimeType: toolMimeType(srcExt), buffer: outBuf };
}

export async function runExtractAudioTool(
  buffer: Buffer,
  filename: string,
  srcExt: string,
  options: WebToolOptions,
  signal?: AbortSignal
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const base = path.parse(filename).name || 'media';
  const format = options.extractAudio?.format ?? 'mp3';
  const outName = `${base}.${format}`;
  const outBuf = await convertToolBuffer(buffer, srcExt, format, {}, outName, signal);
  return { filename: outName, mimeType: toolMimeType(format), buffer: outBuf };
}

function prefillPlanOf(report: MetadataReport): { keys: readonly string[]; groups: readonly string[] } {
  const rawExt = typeof report.File?.FileTypeExtension === 'string' ? report.File.FileTypeExtension.trim().toLowerCase() : '';
  if (rawExt === 'pdf') return { keys: PDF_PREFILL_KEYS, groups: PDF_READ_GROUPS };
  if (IMAGE_METADATA_EXTS.has(rawExt)) return { keys: IMAGE_PREFILL_KEYS, groups: IMAGE_READ_GROUPS };
  if (MEDIA_METADATA_EXTS.has(rawExt)) return { keys: MEDIA_PREFILL_KEYS, groups: MEDIA_READ_GROUPS };
  return { keys: EDITABLE_METADATA_KEYS, groups: FALLBACK_READ_GROUPS };
}

function lookupGroupCandidate(group: Record<string, unknown>, candidates: readonly string[]): unknown {
  for (const name of candidates) {
    if (group[name] !== undefined) return group[name];
    const lower = name.toLowerCase();
    if (group[lower] !== undefined) return group[lower];
  }
  const lowerEntries = new Map<string, unknown>();
  for (const [key, value] of Object.entries(group)) {
    const lower = key.toLowerCase();
    if (!lowerEntries.has(lower)) lowerEntries.set(lower, value);
  }
  for (const name of candidates) {
    const matched = lowerEntries.get(name.toLowerCase());
    if (matched !== undefined) return matched;
  }
  return undefined;
}

function prefillCandidateValue(groupName: string, group: Record<string, unknown>, fieldKey: string): unknown {
  if (fieldKey === 'Description') {
    const candidates = groupName === 'EXIF' ? ['ImageDescription', 'Description'] : ['Description', 'ImageDescription', 'Comment'];
    return lookupGroupCandidate(group, candidates);
  }
  if (fieldKey === 'Author') {
    const candidates = groupName === 'PDF' ? ['Author', 'Creator'] : ['Author'];
    return lookupGroupCandidate(group, candidates);
  }
  return lookupGroupCandidate(group, [fieldKey]);
}

/** Extracts format-writable string metadata fields from a `MetadataReport` for `/edit-metadata` form prefill. */
export function extractPrefillMetadataFields(report: MetadataReport): Record<string, string> {
  const fields: Record<string, string> = {};
  const { keys, groups } = prefillPlanOf(report);
  for (const fieldKey of keys) {
    for (const groupName of groups) {
      const group = report[groupName];
      if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
      const rawValue = prefillCandidateValue(groupName, group, fieldKey);
      if (typeof rawValue === 'string' && rawValue.trim()) {
        fields[fieldKey] = rawValue.trim().slice(0, MAX_METADATA_VALUE_CHARS);
        break;
      }
      if (Array.isArray(rawValue)) {
        const joined = rawValue
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .join(', ')
          .trim();
        if (joined) {
          fields[fieldKey] = joined.slice(0, MAX_METADATA_VALUE_CHARS);
          break;
        }
      }
    }
  }
  return fields;
}

export {
  archiveCreateOptionsOf,
  archiveExtractOptionsOf,
  cropPdfOptionsOf,
  nupPdfOptionsOf,
  pageNumbersOptionsOf,
  runArchiveCreateTool,
  runArchiveExtractTool,
  runCropPdfTool,
  runFlattenPdfTool,
  runLinearizePdfTool,
  runNupPdfTool,
  runPageNumbersTool,
  runRepairPdfTool,
  runVerifyPdfSignatureTool,
  WEB_TOOL_ARCHIVE_CREATE_FORMATS,
} from './web-tool-pdf-archive-ops';
