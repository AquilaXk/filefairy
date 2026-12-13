import { NextRequest, NextResponse } from 'next/server';
import { storageProvider as s3Storage } from '@/lib/storage';
import { Readable } from 'node:stream';
import { denyUnlessOwner, resolveObjectOwnership } from '@/lib/api-keys/owner-access';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { isAnonymousUserId } from '@/lib/auth/anonymous-identity';
import {
  DOWNLOAD_SECURITY_HEADERS,
  INLINE_PREVIEW_SECURITY_HEADERS,
  attachmentContentDisposition,
  inlineContentDisposition,
  isSafeInlineMimeType,
} from '@/lib/api/content-disposition';
import { parseByteRange, satisfiedContentRange, unsatisfiedContentRange } from '@/lib/api/http-range';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { deliveryTrackedStream } from '@/lib/api/delivery-stream';
import { deleteResult, eraseOwnedFile, recordServed, resultAvailability } from '@/lib/storage/retention-service';
import { isRetainedKey, type RetentionReason } from '@/lib/storage/result-retention';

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
  | { resolved: false; denied?: undefined; stored?: undefined; ownerUserId?: undefined }
  | { resolved: true; denied: NextResponse; stored?: undefined; ownerUserId?: string }
  | { resolved: true; denied?: undefined; stored: Awaited<ReturnType<typeof s3Storage.stat>>; ownerUserId: string | undefined }
> {
  const ownership = await resolveObjectOwnership(key);
  if (!ownership.resolved) {
    return { resolved: false };
  }
  const denied = await denyUnlessOwner(req, ownership.ownerUserId, STORAGE_DOWNLOAD_SCOPE, notFound, { allowSandbox });
  if (denied) {
    return { resolved: true, denied, ownerUserId: ownership.ownerUserId };
  }
  return { resolved: true, stored: await s3Storage.stat(key), ownerUserId: ownership.ownerUserId };
}

function canProbeLiteralKey(rawKey: string, fullKey: string, primaryResolved: boolean): boolean {
  return rawKey !== fullKey && (primaryResolved || !fullKey.split('/').some((seg) => seg === '.' || seg === '..'));
}

type StorageStat = Awaited<ReturnType<typeof s3Storage.stat>>;

type AuthorizedStorageTarget =
  | { response: NextResponse }
  | { resolvedKey: string; stored: StorageStat; ownerUserId: string | undefined };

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
  try {
    const primary = await authorizeAndStat(req, fullKey, notFound, allowSandbox);
    if (primary.denied) return { response: primary.denied };
    ownershipResolved = primary.resolved;
    stored = primary.stored ?? null;
    ownerUserId = primary.ownerUserId;
    if (!stored && canProbeLiteralKey(rawKey, fullKey, primary.resolved)) {
      const literal = await authorizeAndStat(req, rawKey, notFound, allowSandbox);
      if (literal.denied) return { response: literal.denied };
      if (literal.resolved) {
        ownershipResolved = true;
        if (literal.stored) {
          resolvedKey = rawKey;
          stored = literal.stored;
          ownerUserId = literal.ownerUserId;
        }
      }
    }
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return { response: problem };
    throw err;
  }
  if (!ownershipResolved) {
    return { response: notFound() };
  }
  return { resolvedKey, stored, ownerUserId };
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
  const { resolvedKey, stored } = authorized;

  // A result the retention rule deleted answers 410 to its owner, also in the moments before the sweep removes the object.
  if (!stored) {
    const availability = await resultAvailability(fullKey);
    return availability?.state === 'deleted' ? goneResponse(availability.reason) : notFound();
  }
  const availability = await resultAvailability(resolvedKey);
  if (availability?.state === 'deleted') {
    await deleteResult(s3Storage, resolvedKey).catch((error: unknown) => {
      console.warn(`[StorageDownload] Could not delete the expired result "${resolvedKey}"; the sweep tries again:`, error);
    });
    return goneResponse(availability.reason);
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
    return NextResponse.json(
      { success: false, error: 'Requested range not satisfiable.' },
      {
        status: 416,
        headers: { ...fileHeaders, 'Content-Range': unsatisfiedContentRange(stored.size) },
      }
    );
  }

  const byteRange = range.kind === 'partial' ? { start: range.start, end: range.end } : undefined;
  let nodeStream;
  try {
    nodeStream = await s3Storage.openReadStream(resolvedKey, byteRange);
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return problem;
    throw err;
  }
  if (!nodeStream) {
    return notFound();
  }

  const first = range.kind === 'partial' ? range.start : 0;
  const length = range.kind === 'partial' ? range.end - range.start + 1 : stored.size;
  const webStream: ReadableStream<Uint8Array> = isRetainedKey(resolvedKey)
    ? deliveryTrackedStream(nodeStream as Readable, length, (sent) =>
        sent > 0 || sent === length ? noteDelivery(resolvedKey, { first, last: first + sent - 1, size: stored.size }) : Promise.resolve()
      )
    : (Readable.toWeb(nodeStream as Readable) as unknown as ReadableStream<Uint8Array>);
  if (range.kind === 'partial') {
    return new NextResponse(webStream, {
      status: 206,
      headers: {
        ...contentHeaders,
        'Content-Range': satisfiedContentRange(range.start, range.end, stored.size),
        'Content-Length': String(range.end - range.start + 1),
      },
    });
  }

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
    console.error(`[StorageDownload] Could not record the delivery of "${key}":`, error);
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
  const { resolvedKey, stored, ownerUserId } = authorized;

  const availability = await resultAvailability(resolvedKey);
  if (!stored && !availability) {
    return notFound();
  }

  try {
    await eraseOwnedFile(s3Storage, resolvedKey);
  } catch (err: unknown) {
    const problem = storageErrorResponse(err, instanceUri);
    if (problem) return problem;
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

  return NextResponse.json(
    { success: true, message: 'File removed.' },
    { status: 200, headers: { 'Cache-Control': PRIVATE_NO_STORE } }
  );
}
