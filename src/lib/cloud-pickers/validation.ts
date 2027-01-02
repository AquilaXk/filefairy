import { URL_IMPORT_MAX_BYTES } from '../plan-limits';
import type { CloudPickerProviderId } from './config';

export type CloudPickerErrorCode =
  | 'not_configured'
  | 'cancelled'
  | 'sdk_load_failed'
  | 'invalid_url'
  | 'unsupported_type'
  | 'file_too_large'
  | 'download_failed';

export class CloudPickerError extends Error {
  readonly code: CloudPickerErrorCode;

  constructor(code: CloudPickerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CloudPickerError';
    this.code = code;
  }
}

const MAX_PICKER_URL_LENGTH = 4096;
const MAX_FILENAME_LENGTH = 255;
const GOOGLE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const MIME_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const GOOGLE_WORKSPACE_NATIVE_PREFIX = 'application/vnd.google-apps.';

/** Strict hostname allowlists for direct download URLs returned by third-party cloud pickers. */
const ALLOWED_PROVIDER_HOSTS: Readonly<Record<CloudPickerProviderId, readonly string[]>> = {
  googleDrive: ['www.googleapis.com'],
  dropbox: ['dl.dropboxusercontent.com', '.dropboxusercontent.com', 'content.dropboxapi.com'],
  onedrive: [
    '.sharepoint.com',
    '.1drv.com',
    '.livefilestore.com',
    '.onedrive.com',
    '.storage.live.com',
    'graph.microsoft.com',
    'api.onedrive.com',
  ],
};

/** Checks whether `hostname` matches the provider's exact domain or dot-delimited subdomain allowlist. */
export function isAllowedCloudPickerHost(provider: CloudPickerProviderId, hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized.includes('..')) return false;
  const rules = ALLOWED_PROVIDER_HOSTS[provider];
  return rules.some((rule) => {
    if (rule.startsWith('.')) {
      return normalized.endsWith(rule) && normalized.length > rule.length;
    }
    return normalized === rule;
  });
}

/** Validates a download URL returned by a cloud picker fail-closed (HTTPS only, no credentials, provider host allowlist). */
export function validateCloudPickerUrl(provider: CloudPickerProviderId, rawUrl: string): string {
  if (typeof rawUrl !== 'string') {
    throw new CloudPickerError('invalid_url', 'Cloud picker returned an empty download URL.');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PICKER_URL_LENGTH) {
    throw new CloudPickerError('invalid_url', 'Cloud picker returned an invalid download URL length.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new CloudPickerError('invalid_url', 'Cloud picker returned a malformed URL.', { cause: error });
  }
  if (parsed.protocol !== 'https:') {
    throw new CloudPickerError('invalid_url', 'Only HTTPS cloud download URLs are allowed.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CloudPickerError('invalid_url', 'Download URLs with embedded credentials are rejected.');
  }
  if (!isAllowedCloudPickerHost(provider, parsed.hostname)) {
    throw new CloudPickerError('invalid_url', `Download host "${parsed.hostname}" is not allowed for ${provider}.`);
  }
  return parsed.toString();
}

/** Validates a Google Drive file ID before embedding it in the Drive API download URL. */
export function validateGoogleDriveFileId(rawId: unknown): string {
  if (typeof rawId !== 'string' || !GOOGLE_FILE_ID_PATTERN.test(rawId.trim())) {
    throw new CloudPickerError('invalid_url', 'Google Picker returned an invalid file identifier.');
  }
  return rawId.trim();
}

/** Strips path separators and control characters from a cloud-picker filename and enforces a safe basename. */
export function sanitizeCloudPickerFilename(rawName: unknown, fallback = 'cloud_file.bin'): string {
  if (typeof rawName !== 'string') return fallback;
  const normalized = rawName.replace(/[\x00-\x1F\x7F]/g, '').trim();
  const base = normalized.split(/[/\\]/).pop()?.trim() ?? '';
  if (!base || base === '.' || base === '..') return fallback;
  return base.slice(0, MAX_FILENAME_LENGTH);
}

/** Sanitizes an optional MIME type string returned by a picker, falling back to `application/octet-stream`. */
export function sanitizeCloudPickerMimeType(rawMime: unknown): string {
  if (typeof rawMime !== 'string') return 'application/octet-stream';
  const base = rawMime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!base || base.length > 128 || !MIME_TYPE_PATTERN.test(base)) {
    return 'application/octet-stream';
  }
  return base;
}

export interface CloudPickerFileMetadata {
  readonly name?: unknown;
  readonly sizeBytes?: unknown;
  readonly mimeType?: unknown;
  readonly maxBytes?: number;
}

export interface ValidatedCloudPickerFileMeta {
  readonly filename: string;
  readonly mimeType: string;
  readonly declaredSizeBytes?: number;
}

/**
 * Validates file metadata from a consumer cloud picker before downloading bytes:
 * rejects Google Workspace virtual docs/folders (`application/vnd.google-apps.*`) and files exceeding `maxBytes`.
 */
export function validateCloudPickerFileMeta(meta: CloudPickerFileMetadata): ValidatedCloudPickerFileMeta {
  const maxBytes = meta.maxBytes ?? URL_IMPORT_MAX_BYTES;
  const rawMime = typeof meta.mimeType === 'string' ? meta.mimeType.trim().toLowerCase() : '';
  if (rawMime.startsWith(GOOGLE_WORKSPACE_NATIVE_PREFIX)) {
    throw new CloudPickerError(
      'unsupported_type',
      'Google Workspace virtual files must be exported before importing.'
    );
  }

  let declaredSizeBytes: number | undefined;
  if (meta.sizeBytes !== undefined && meta.sizeBytes !== null) {
    if (typeof meta.sizeBytes !== 'number' || !Number.isFinite(meta.sizeBytes) || meta.sizeBytes < 0) {
      throw new CloudPickerError('download_failed', 'Cloud picker reported an invalid file size.');
    }
    if (meta.sizeBytes > maxBytes) {
      throw new CloudPickerError('file_too_large', `Selected cloud file exceeds the ${maxBytes}-byte limit.`);
    }
    declaredSizeBytes = meta.sizeBytes;
  }

  return {
    filename: sanitizeCloudPickerFilename(meta.name),
    mimeType: sanitizeCloudPickerMimeType(meta.mimeType),
    ...(declaredSizeBytes !== undefined ? { declaredSizeBytes } : {}),
  };
}

/** Enforces that a downloaded blob or byte length does not exceed `maxBytes`. */
export function assertDownloadedSizeWithinLimit(byteLength: number, maxBytes: number = URL_IMPORT_MAX_BYTES): void {
  if (!Number.isFinite(byteLength) || byteLength < 0) {
    throw new CloudPickerError('download_failed', 'Downloaded cloud file had an invalid byte length.');
  }
  if (byteLength > maxBytes) {
    throw new CloudPickerError('file_too_large', `Downloaded cloud file exceeds the ${maxBytes}-byte limit.`);
  }
}
