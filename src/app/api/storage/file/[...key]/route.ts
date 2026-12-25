import { NextRequest, NextResponse } from 'next/server';
import { storageProvider as s3Storage } from '@/lib/storage';
import { Readable } from 'node:stream';
import { denyUnlessOwner, resolveObjectOwnership } from '@/lib/api-keys/owner-access';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import type { QuotaUsage } from '@/lib/api-keys/types';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { isAnonymousUserId } from '@/lib/auth/anonymous-identity';
import {
  DOWNLOAD_SECURITY_HEADERS,
  INLINE_PREVIEW_SECURITY_HEADERS,
  attachmentContentDisposition,
  inlineContentDisposition,
  isSafeInlineMimeType,
} from '@/lib/api/content-disposition';
import { parseByteRange, satisfiedContentRange, unsatisfiedContentRange } from '@/lib/api/http-range';
import {
  MIN_COMPRESS_BYTES,
  appendVaryHeader,
  compressReadableStream,
  hasNoTransformDirective,
  isCompressibleMimeType,
  negotiateContentEncoding,
  weakEncodingEtag,
} from '@/lib/api/http-compression';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { deliveryTrackedStream } from '@/lib/api/delivery-stream';
import { deleteResult, eraseOwnedFile, recordServed, resultAvailability } from '@/lib/storage/retention-service';
import { isRetainedKey, type RetentionReason } from '@/lib/storage/result-retention';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/storage/file/[...key]');

export const dynamic = 'force-dynamic';

const STORAGE_DOWNLOAD_SCOPE = 'storage:download';
/** Outputs can be private to one user and expire with their storage TTL, so no shared cache may keep them. */
const PRIVATE_NO_STORE = 'private, no-store';

const GONE_MESSAGE =
  'This file was deleted. A result is deleted shortly after it has been downloaded completely, or when nobody downloaded it in time. Convert the file again to get a new one.';
const CAPACITY_GONE_MESSAGE =
  'This file was deleted early because the server ran out of disk space. Convert the file again to get a new one.';

/**
 * Decodes a still-encoded path key. Next.js already decodes catch-all segments, so a key that
 * legitimately contains `%` (for example `50% off.pdf`) is not valid percent-encoding: it is then
 * used as-is. Ownership is always checked on the key that actually matched a stored object.
 */
function decodeStorageKey(rawKey: string): string | undefined {
  try {
    return decodeURIComponent(rawKey);
  } catch (error) {
    if (error instanceof URIError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Resolves ownership and denies unauthorized callers BEFORE probing storage (`stat`), so callers who do not own a key
 * never trigger remote `HEAD` / disk `stat` calls.
 */
async function authorizeAndStat(
  req: NextRequest,
  key: string,
  notFound: () => NextResponse,
  allowSandbox = false
): Promise<
  | { resolved: false; denied?: undefined; stored?: undefined; ownerUserId?: undefined; rateLimit?: undefined }
  | { resolved: true; denied: NextResponse; stored?: undefined; ownerUserId?: string; rateLimit?: QuotaUsage }
  | { resolved: true; denied?: undefined; stored: Awaited<ReturnType<typeof s3Storage.stat>>; ownerUserId: string | undefined; rateLimit?: QuotaUsage }
> {
  const ownership = await resolveObjectOwnership(key);
  if (!ownership.resolved) {
    return { resolved: false };
  }
  let rateLimit: QuotaUsage | undefined;
  const denied = await denyUnlessOwner(req, ownership.ownerUserId, STORAGE_DOWNLOAD_SCOPE, notFound, {
    allowSandbox,
    onRateLimit: (rl) => {
      rateLimit = rl;
    },
  });
  if (denied) {
    return { resolved: true, denied, ownerUserId: ownership.ownerUserId, rateLimit };
  }
  return { resolved: true, stored: await s3Storage.stat(key), ownerUserId: ownership.ownerUserId, rateLimit };
}

function canProbeLiteralKey(rawKey: string, fullKey: string, primaryResolved: boolean): boolean {
  return rawKey !== fullKey && (primaryResolved || !fullKey.split('/').some((seg) => seg === '.' || seg === '..'));
}

type StorageStat = Awaited<ReturnType<typeof s3Storage.stat>>;

type AuthorizedStorageTarget =
  | { response: NextResponse }
  | { resolvedKey: string; stored: StorageStat; ownerUserId: string | undefined; rateLimit?: QuotaUsage };

async function resolveAuthorizedStorageTarget(
  req: NextRequest,
  rawKey: string,
  fullKey: string,
  instanceUri: string,
  notFound: () => NextResponse,
  allowSandbox = false
): Promise<AuthorizedStorageTarget> {
  let resolvedKey = fullKey;
  let stored: StorageStat = null;
  let ownershipResolved = false;
  let ownerUserId: string | undefined;
  let rateLimit: QuotaUsage | undefined;
  try {
    const primary = await authorizeAndStat(req, fullKey, notFound, allowSandbox);
    if (primary.denied) return { response: primary.denied };
    ownershipResolved = primary.resolved;
    stored = primary.stored ?? null;
    ownerUserId = primary.ownerUserId;
    rateLimit = primary.rateLimit;
    if (!stored && canProbeLiteralKey(rawKey, fullKey, primary.resolved)) {
      const literal = await authorizeAndStat(req, rawKey, notFound, allowSandbox);
      if (literal.denied) return { response: literal.denied };
      if (literal.resolved) {
        ownershipResolved = true;
        rateLimit = literal.rateLimit ?? rateLimit;
        if (literal.stored) {
          resolvedKey = rawKey;
          stored = literal.stored;
          ownerUserId = literal.ownerUserId;
        }
      }
    }
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return { response: withRateLimitHeaders(problem, rateLimit) };
    throw err;
  }
  if (!ownershipResolved) {
    return { response: withRateLimitHeaders(notFound(), rateLimit) };
  }
  return { resolvedKey, stored, ownerUserId, rateLimit };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ key: string[] }> }
) {
  const { key: keySegments } = await params;
  const rawKey = Array.isArray(keySegments) ? keySegments.join('/') : keySegments;
  const fullKey = decodeStorageKey(rawKey) ?? rawKey;
  // Owned objects answer other callers with this same response, so their existence is not revealed.
  const notFound = () =>
    NextResponse.json(
      { success: false, error: `Object not found for key: "${fullKey}"` },
      { status: 404, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
    );

  const goneResponse = (reason: RetentionReason | undefined) =>
    NextResponse.json(
      { success: false, error: reason === 'capacity' ? CAPACITY_GONE_MESSAGE : GONE_MESSAGE, reason },
      { status: 410, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
    );

  const instanceUri = req.nextUrl?.pathname || '/api/storage/file';
  const authorized = await resolveAuthorizedStorageTarget(req, rawKey, fullKey, instanceUri, notFound, true);
  if ('response' in authorized) return authorized.response;
  const { resolvedKey, stored, rateLimit } = authorized;
  const withLimits = (res: NextResponse) => withRateLimitHeaders(res, rateLimit);

  // A result the retention rule deleted answers 410 to its owner, also in the moments before the sweep removes the object.
  if (!stored) {
    const availability = await resultAvailability(fullKey);
    return withLimits(availability?.state === 'deleted' ? goneResponse(availability.reason) : notFound());
  }
  const availability = await resultAvailability(resolvedKey);
  if (availability?.state === 'deleted') {
    await deleteResult(s3Storage, resolvedKey).catch((error: unknown) => {
      log.warn(`[StorageDownload] Could not delete the expired result "${resolvedKey}"; the sweep tries again:`, { error: formatSafeLogError(error) });
    });
    return withLimits(goneResponse(availability.reason));
  }

  const inlineParam = req.nextUrl?.searchParams?.get('inline') ?? new URL(req.url).searchParams.get('inline');
  const wantsInline = inlineParam === '1' || inlineParam === 'true';
  const serveInline = wantsInline && isSafeInlineMimeType(stored.mimeType);
  const fileHeaders: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': PRIVATE_NO_STORE,
    ...(serveInline ? INLINE_PREVIEW_SECURITY_HEADERS : DOWNLOAD_SECURITY_HEADERS),
    'ETag': stored.etag,
  };
  const contentDisposition = serveInline
    ? inlineContentDisposition(stored.filename)
    : attachmentContentDisposition(stored.filename);
  const contentHeaders: Record<string, string> = {
    ...fileHeaders,
    'Content-Type': stored.mimeType,
    'Content-Disposition': contentDisposition,
    // A proxy that buffers the body would take all of it at once, and a slow client would look delivered.
    'X-Accel-Buffering': 'no',
  };

  const range = parseByteRange(req.headers.get('range'), stored.size);
  if (range.kind === 'unsatisfiable') {
    return withLimits(
      NextResponse.json(
        { success: false, error: 'Requested range not satisfiable.' },
        {
          status: 416,
          headers: { ...fileHeaders, 'Content-Range': unsatisfiedContentRange(stored.size) },
        }
      )
    );
  }

  const byteRange = range.kind === 'partial' ? { start: range.start, end: range.end } : undefined;
  let nodeStream;
  try {
    nodeStream = await s3Storage.openReadStream(resolvedKey, byteRange);
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return withLimits(problem);
    throw err;
  }
  if (!nodeStream) {
    return withLimits(notFound());
  }

  if (range.kind === 'partial') {
    return withLimits(buildPartialDownloadResponse(nodeStream as Readable, resolvedKey, stored.size, range, contentHeaders));
  }

  return withLimits(buildFullDownloadResponse(req, nodeStream as Readable, resolvedKey, stored, contentHeaders));
}

function wrapDownloadStream(
  nodeStream: Readable,
  resolvedKey: string,
  first: number,
  length: number,
  totalSize: number
): ReadableStream<Uint8Array> {
  if (!isRetainedKey(resolvedKey)) {
    return Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  }
  return deliveryTrackedStream(nodeStream, length, (sent) =>
    sent > 0 || sent === length ? noteDelivery(resolvedKey, { first, last: first + sent - 1, size: totalSize }) : Promise.resolve()
  );
}

function buildPartialDownloadResponse(
  nodeStream: Readable,
  resolvedKey: string,
  totalSize: number,
  range: { start: number; end: number },
  contentHeaders: Record<string, string>
): NextResponse {
  const length = range.end - range.start + 1;
  const webStream = wrapDownloadStream(nodeStream, resolvedKey, range.start, length, totalSize);
  return new NextResponse(webStream, {
    status: 206,
    headers: {
      ...contentHeaders,
      'Content-Range': satisfiedContentRange(range.start, range.end, totalSize),
      'Content-Length': String(length),
    },
  });
}

function buildFullDownloadResponse(
  req: NextRequest,
  nodeStream: Readable,
  resolvedKey: string,
  stored: { size: number; mimeType: string; etag: string },
  contentHeaders: Record<string, string>
): NextResponse {
  const compressibleFull =
    stored.size >= MIN_COMPRESS_BYTES &&
    isCompressibleMimeType(stored.mimeType) &&
    !hasNoTransformDirective(contentHeaders['Cache-Control']);
  if (compressibleFull) {
    contentHeaders['Vary'] = appendVaryHeader(contentHeaders['Vary'], 'Accept-Encoding');
  }

  const encoding =
    compressibleFull && req.method !== 'HEAD'
      ? negotiateContentEncoding(req.headers.get('accept-encoding'))
      : null;

  if (encoding) {
    const compressedStream = compressReadableStream(nodeStream, encoding, {
      sizeHint: stored.size,
      onComplete: isRetainedKey(resolvedKey)
        ? () => noteDelivery(resolvedKey, { first: 0, last: stored.size - 1, size: stored.size })
        : undefined,
    });
    return new NextResponse(compressedStream, {
      status: 200,
      headers: {
        ...contentHeaders,
        'Content-Encoding': encoding,
        'ETag': weakEncodingEtag(stored.etag, encoding),
      },
    });
  }

  const webStream = wrapDownloadStream(nodeStream, resolvedKey, 0, stored.size, stored.size);
  return new NextResponse(webStream, {
    status: 200,
    headers: {
      ...contentHeaders,
      'Content-Length': stored.size.toString(),
    },
  });
}

/** Bytes `[first, last]` that were handed to the client; a result whose delivery cannot be recorded is deleted when its undelivered time ends, so the download itself is not failed. */
async function noteDelivery(key: string, range: { first: number; last: number; size: number }): Promise<void> {
  try {
    await recordServed(key, range);
  } catch (error) {
    log.error(`[StorageDownload] Could not record the delivery of "${key}":`, { error: formatSafeLogError(error) });
  }
}

/**
 * Immediately deletes a stored output and its retention metadata on caller request:
 * - Anonymous outputs (`results/<jobId>/...`, `uploads/...`) use capability-URL authorization matching `GET`.
 * - User-owned outputs require the owning user's session (with Origin check) or `storage:download` API key, and also remove
 *   any matching dashboard file-history entry so the account view reflects deletion immediately.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ key: string[] }> }
) {
  const { key: keySegments } = await params;
  const rawKey = Array.isArray(keySegments) ? keySegments.join('/') : keySegments;
  const fullKey = decodeStorageKey(rawKey) ?? rawKey;
  const notFound = () =>
    NextResponse.json(
      { success: false, error: `Object not found for key: "${fullKey}"` },
      { status: 404, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
    );

  const instanceUri = req.nextUrl?.pathname || '/api/storage/file';
  const authorized = await resolveAuthorizedStorageTarget(req, rawKey, fullKey, instanceUri, notFound);
  if ('response' in authorized) return authorized.response;
  const { resolvedKey, stored, ownerUserId, rateLimit } = authorized;
  const withLimits = (res: NextResponse) => withRateLimitHeaders(res, rateLimit);

  const availability = await resultAvailability(resolvedKey);
  if (!stored && !availability) {
    return withLimits(notFound());
  }

  try {
    await eraseOwnedFile(s3Storage, resolvedKey);
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return withLimits(problem);
    throw err;
  }

  if (ownerUserId && !isAnonymousUserId(ownerUserId)) {
    const expectedPath = `/api/storage/file/${resolvedKey}`;
    const files = await redisKeyStore.listUserFiles(ownerUserId).catch(() => []);
    for (const entry of files) {
      let decodedUrl = entry.downloadUrl;
      try {
        decodedUrl = decodeURIComponent(entry.downloadUrl);
      } catch {
        // Keep raw URL when percent-decoding fails.
      }
      if (entry.storageKey === resolvedKey || decodedUrl === expectedPath) {
        await redisKeyStore.deleteUserFile(ownerUserId, entry.id).catch(() => false);
      }
    }
  }

  return withLimits(
    NextResponse.json(
      { success: true, message: 'File removed.' },
      { status: 200, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
    )
  );
}
