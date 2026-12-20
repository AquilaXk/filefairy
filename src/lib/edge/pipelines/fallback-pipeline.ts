/**
 * Serverless Fail-Closed Bridge & Fallback Pipeline (Level 4 - L4)
 *
 * Enforces the core privacy and security invariants:
 * 1. Fail-Closed Principle: If clientEdgeMode === true is set by user, conversions
 *    that cannot be executed in the local browser edge MUST NOT silently upload to cloud.
 * 2. Explicit Consent Routing: Only route to Cloud Serverless API (/api/convert)
 *    when user has not strictly enforced client-only execution.
 */

import { ConversionFailedError, ConversionOptions, ConversionQueueItem } from '../../types';
import { serverRefusal } from '../../conversion-failure';
import { sanitizeDownloadLeafFilename } from '../../download-filename';
import { resolveConversionTier, TierResolution, EdgeCapabilities } from '../tier-router';
import { CONVERSION_WARNINGS_HEADER, parseConversionWarningsHeader } from '../../api/conversion-warnings';

/**
 * Custom error thrown when client-edge execution is strictly mandated but unavailable.
 */
export class EdgeConversionRefusalError extends Error {
  public readonly code = 'EDGE_CONVERSION_REFUSED';
  public readonly sourceFormat: string;
  public readonly targetFormat: string;

  constructor(sourceFormat: string, targetFormat: string, reason: string) {
    super(
      `Client Edge policy violation: Format conversion from ${sourceFormat.toUpperCase()} to ${targetFormat.toUpperCase()} is not available in local browser sandbox (${reason}), and clientEdgeMode is strictly enforced without cloud fallback consent.`
    );
    this.name = 'EdgeConversionRefusalError';
    this.sourceFormat = sourceFormat;
    this.targetFormat = targetFormat;
  }
}

/**
 * Validates execution policy and ensures fail-closed protection against silent cloud upload.
 */
export function validateExecutionPolicy(
  sourceFormat: string,
  targetFormat: string,
  fileSize: number,
  options: ConversionOptions = {},
  capabilities?: Partial<EdgeCapabilities>
): TierResolution {
  const resolution = resolveConversionTier(
    sourceFormat,
    targetFormat,
    fileSize,
    options,
    capabilities
  );

  // If user explicitly mandated client-edge only (clientEdgeMode === true), but resolved to cloud L4
  if (options.clientEdgeMode === true && resolution.tier === 'L4') {
    throw new EdgeConversionRefusalError(
      sourceFormat,
      targetFormat,
      resolution.reason
    );
  }

  return resolution;
}

export interface CloudConversionResult {
  blob: Blob;
  url: string;
  size: number;
  filename?: string;
  warnings?: string[];
}

const MIME_ZIP = 'application/zip';

export function filenameFromContentDisposition(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const extMatch = /(?:^|;)\s*filename\*\s*=\s*(?:utf-8|UTF-8)'[^']*'([^;\r\n]+)/i.exec(header);
  if (extMatch) {
    try {
      const decoded = sanitizeDownloadLeafFilename(decodeURIComponent(extMatch[1].trim()));
      if (decoded) return decoded;
    } catch {
      // Fall back to plain filename parameter below.
    }
  }
  const plainMatch = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i.exec(header);
  return sanitizeDownloadLeafFilename(plainMatch?.[1] ?? plainMatch?.[2]);
}

const RETRYABLE_CONVERT_STATUSES = new Set([409, 429, 502, 503, 504]);
const FALLBACK_MAX_RETRIES = 2;
const FALLBACK_BASE_DELAY_MS = 400;
const FALLBACK_MAX_DELAY_MS = 10_000;

function createFallbackIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function parseRetryDelayMs(headerValue: string | null | undefined, attempt: number): number {
  if (headerValue) {
    const trimmed = headerValue.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(FALLBACK_MAX_DELAY_MS, Math.max(0, Number.parseInt(trimmed, 10) * 1000));
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      return Math.min(FALLBACK_MAX_DELAY_MS, Math.max(0, parsedDate - Date.now()));
    }
  }
  return Math.min(FALLBACK_MAX_DELAY_MS, FALLBACK_BASE_DELAY_MS * 2 ** attempt);
}

function waitForRetryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchFallbackWithRetry(
  buildBody: () => FormData,
  key: string,
  signal?: AbortSignal
): Promise<Response | undefined> {
  let res: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch('/api/convert', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: buildBody(),
        signal,
      });
    } catch (error) {
      if (signal?.aborted || attempt >= FALLBACK_MAX_RETRIES) throw error;
      await waitForRetryDelay(parseRetryDelayMs(null, attempt), signal);
      continue;
    }

    if (res.ok || !RETRYABLE_CONVERT_STATUSES.has(res.status) || attempt >= FALLBACK_MAX_RETRIES) {
      return res;
    }
    const delayMs = parseRetryDelayMs(res.headers?.get?.('retry-after'), attempt);
    await res.body?.cancel?.().catch(() => undefined);
    await waitForRetryDelay(delayMs, signal);
  }
}

/**
 * Executes serverless cloud conversion; the server keeps the result until the retention rule of entry 125 deletes it.
 * Attaches an `Idempotency-Key` and safely retries transient 409/429/502/503/504 responses under the same key.
 */
export async function executeServerlessCloudFallback(
  file: File | Blob,
  targetFormat: string,
  options: ConversionOptions = {},
  signal?: AbortSignal,
  idempotencyKey?: string
): Promise<CloudConversionResult> {
  const key = idempotencyKey || createFallbackIdempotencyKey();
  const buildBody = () => {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('targetFormat', targetFormat);
    formData.append('options', JSON.stringify(options));
    return formData;
  };

  const res = await fetchFallbackWithRetry(buildBody, key, signal);

  if (!res || !res.ok) {
    throw serverRefusal(await res?.json().catch(() => ({})), res?.status ?? 503, 'Serverless cloud conversion failed.');
  }

  const blob = await res.blob();
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new ConversionFailedError('This runtime cannot create a download URL for the converted file.');
  }
  const url = URL.createObjectURL(blob);
  const headerFilename = filenameFromContentDisposition(res.headers?.get?.('content-disposition'));
  const contentType = (res.headers?.get?.('content-type') ?? blob.type ?? '').split(';')[0]?.trim().toLowerCase();
  const baseName = file instanceof File && file.name ? file.name.replace(/\.[^/.]+$/, '') || file.name : undefined;
  const inferredZipName =
    !headerFilename && contentType === MIME_ZIP && targetFormat.toLowerCase() !== 'zip' && baseName
      ? `${baseName}.zip`
      : undefined;
  const filename = headerFilename ?? inferredZipName;
  const warnings = parseConversionWarningsHeader(res.headers?.get?.(CONVERSION_WARNINGS_HEADER));

  return {
    blob,
    url,
    size: blob.size,
    ...(filename ? { filename } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Checks whether an item conversion is permissible under privacy policy.
 */
export function isCloudFallbackPermitted(item: ConversionQueueItem): boolean {
  // If user explicitly required client edge only, cloud fallback is disallowed
  return item.options.clientEdgeMode !== true;
}
