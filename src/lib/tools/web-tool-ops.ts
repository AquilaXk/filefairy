import fs from 'node:fs';
import path from 'node:path';
import type { PdfAccess } from '../conversions/pdf-access';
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
import { writeMetadata } from '../jobs/metadata/write';
import { dispatchEngine } from '../queue/dispatch-engine';
import { thumbnailPlan } from '../queue/graph/thumbnail-node';
import { getFormatByExtension } from '../registry';
import type { PdfRedactOptions, PdfRedactRegion, PdfSignOptions } from '../types';
import type { MetadataEditsMap, WebToolOptions } from './tool-names';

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

const MAX_P12_BASE64_CHARS = Math.ceil(MAX_P12_DECODED_BYTES / 3) * 4 + 8;
const MAX_WATERMARK_IMAGE_BASE64_CHARS = 7_200_000;
const MAX_REDACT_PATTERNS = 100;
const MAX_REDACT_PATTERN_CHARS = 256;
const MAX_REDACT_REGIONS = 500;
const MAX_METADATA_FIELDS = 64;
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

function parseVisibleSignBox(raw: unknown, refuse: RefuseOptionsFn): PdfSignOptions['visible'] {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) refuse('"sign.visible" must be an object.');
  const text = readBoundedOptionalString(raw.text, 'sign.visible.text', MAX_VISIBLE_TEXT_CHARS, refuse);
  return {
    ...(typeof raw.page === 'number' && Number.isInteger(raw.page) ? { page: raw.page } : {}),
    ...(typeof raw.x === 'number' && Number.isFinite(raw.x) ? { x: raw.x } : {}),
    ...(typeof raw.y === 'number' && Number.isFinite(raw.y) ? { y: raw.y } : {}),
    ...(typeof raw.width === 'number' && Number.isFinite(raw.width) ? { width: raw.width } : {}),
    ...(typeof raw.height === 'number' && Number.isFinite(raw.height) ? { height: raw.height } : {}),
    ...(text ? { text } : {}),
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
      typeof page !== 'number' || !Number.isInteger(page) || page < 1 ||
      typeof x !== 'number' || !Number.isFinite(x) ||
      typeof y !== 'number' || !Number.isFinite(y) ||
      typeof width !== 'number' || !Number.isFinite(width) || width <= 0 ||
      typeof height !== 'number' || !Number.isFinite(height) || height <= 0
    ) {
      refuse(`"redact.regions[${idx}]" requires valid page, x, y, width, and height.`);
    }
    return { page, x, y, width, height };
  });
}

export function redactPdfOptionsOf(
  target: Record<string, unknown>,
  access: { password?: string; confirmEditRights: boolean },
  pageSpec: PageSpecFn,
  refuse: RefuseOptionsFn
): WebToolOptions {
  let patterns: string[] | undefined;
  if (target.patterns !== undefined) {
    if (!Array.isArray(target.patterns) || target.patterns.length > MAX_REDACT_PATTERNS) {
      refuse(`"redact.patterns" must be an array of at most ${MAX_REDACT_PATTERNS} patterns.`);
    }
    patterns = target.patterns
      .map((item, idx) => {
        if (typeof item !== 'string') refuse(`"redact.patterns[${idx}]" must be a string.`);
        if (item.length > MAX_REDACT_PATTERN_CHARS) refuse(`"redact.patterns[${idx}]" is too long.`);
        return item.trim();
      })
      .filter(Boolean);
  }

  let preset: PdfRedactOptions['preset'];
  if (target.preset !== undefined && target.preset !== '') {
    if (typeof target.preset !== 'string' || !VALID_REDACT_PRESETS.has(target.preset)) {
      refuse('"redact.preset" must be "pii" or "strict".');
    }
    preset = target.preset as PdfRedactOptions['preset'];
  }

  let mode: PdfRedactOptions['mode'];
  if (target.mode !== undefined) {
    if (typeof target.mode !== 'string' || !VALID_REDACT_MODES.has(target.mode)) {
      refuse('"redact.mode" must be "auto", "stream", or "rasterize".');
    }
    mode = target.mode as PdfRedactOptions['mode'];
  }

  const regions = parseRedactRegions(target.regions, refuse);
  if ((!patterns || patterns.length === 0) && !preset && (!regions || regions.length === 0)) {
    refuse('Redaction requires at least one pattern, preset, or region.');
  }

  return {
    redact: {
      ...(patterns && patterns.length > 0 ? { patterns } : {}),
      ...(preset ? { preset } : {}),
      ...(regions && regions.length > 0 ? { regions } : {}),
      ...(typeof target.caseSensitive === 'boolean' ? { caseSensitive: target.caseSensitive } : {}),
      pages: pageSpec(target.pages, 'redact.pages'),
      color: readBoundedOptionalString(target.color, 'redact.color', 32, refuse),
      overlayText: readBoundedOptionalString(target.overlayText, 'redact.overlayText', 128, refuse),
      ...(typeof target.stripMetadata === 'boolean' ? { stripMetadata: target.stripMetadata } : {}),
      ...(mode ? { mode } : {}),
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
    } else if (Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length <= MAX_METADATA_VALUE_CHARS)) {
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

export async function runEditMetadataTool(
  buffer: Buffer,
  filename: string,
  options: WebToolOptions,
  access: PdfAccess
): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const edits = options.metadata?.set;
  if (!edits || Object.keys(edits).length === 0) throw new Error('Metadata fields are required.');
  const written = await writeMetadata(buffer, filename, edits, access);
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
    let outBuf = result.buffer;
    if (outBuf.length === 0 && result.filePath) {
      outBuf = await fs.promises.readFile(result.filePath);
    }
    if (result.filePath) {
      await fs.promises.rm(result.filePath, { force: true }).catch(() => undefined);
    }
    const mimeType = getFormatByExtension(targetFormat)?.mimeType ?? 'image/png';
    return { filename: outName, mimeType, buffer: outBuf };
  } finally {
    if (prepared.tempFilePaths) {
      await Promise.allSettled(prepared.tempFilePaths.map((tempPath) => fs.promises.rm(tempPath, { force: true })));
    }
  }
}
