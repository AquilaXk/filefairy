import { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, validateApiAccess } from '@/lib/api-keys/guard';
import { attachmentContentDisposition, DOWNLOAD_SECURITY_HEADERS } from '@/lib/api/content-disposition';
import { readBoundedJson } from '@/lib/api/json-body-bounds';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { maxFileBytes, planOfCaller, URL_IMPORT_MAX_BYTES } from '@/lib/plan-limits';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { createStorageAdapter, credentialsVault } from '@/lib/storage';
import {
  byosErrorResponse,
  isSafeRemotePathSegment,
  MAX_BYOS_CREDENTIAL_ID_CHARS,
  MAX_BYOS_KEY_CHARS,
  openBoundedNodeWebStream,
  safeLeafFilenameOf,
} from '@/lib/storage/byos-browser-import';

export const dynamic = 'force-dynamic';

const MAX_IMPORT_BODY_BYTES = 4 * 1024;
const IMPORT_DEADLINE_MS = 30_000;

/** Downloads one file from a user-owned saved BYOS storage credential under strict byte bounds for the web workbench. */
export const POST = admittingNewFiles(async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/storage/byos/import';
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'credentials:read',
    legacyScopeFallback: 'convert:write',
  });
  if (!auth.authorized || !auth.user) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(
        auth.status ?? 401,
        auth.error ?? 'Unauthorized',
        instanceUri,
        undefined,
        auth.problemType,
        authErrorHeaders(auth)
      ),
      auth.rateLimit
    );
  }

  const extraHeaders = authResponseHeaders(auth);
  const parsed = await readBoundedJson(req, MAX_IMPORT_BODY_BYTES, instanceUri);
  if ('refusal' in parsed) return withRateLimitHeaders(parsed.refusal, auth.rateLimit, extraHeaders);
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'Expected a JSON object body.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }

  const body = parsed.value as Record<string, unknown>;
  const credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : '';
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  if (!credentialId || credentialId.length > MAX_BYOS_CREDENTIAL_ID_CHARS) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'A valid "credentialId" is required.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }
  if (!key || !isSafeRemotePathSegment(key, MAX_BYOS_KEY_CHARS)) {
    return withRateLimitHeaders(
      createProblemDetailsResponse(400, 'A valid remote "key" or file path is required.', instanceUri, 'Bad Request'),
      auth.rateLimit,
      extraHeaders
    );
  }

  let releaseSlot: (() => void) | undefined;
  let streamHandedOff = false;
  let slotReleased = false;
  const releaseSlotOnce = () => {
    if (slotReleased || !releaseSlot) return;
    slotReleased = true;
    releaseSlot();
  };

  try {
    const slot = await acquireSyncSlot(auth.user.id, auth.user.tier);
    if (!slot.granted) return withRateLimitHeaders(concurrencyLimitResponse(slot.limit, instanceUri), auth.rateLimit, extraHeaders);
    releaseSlot = slot.release;

    const credentials = await credentialsVault.get(credentialId, auth.user.id);
    if (!credentials) {
      return withRateLimitHeaders(
        createProblemDetailsResponse(404, 'Saved storage credential was not found.', instanceUri, 'Not Found'),
        auth.rateLimit,
        extraHeaders
      );
    }

    if (credentials.type === 'http') {
      return withRateLimitHeaders(
        createProblemDetailsResponse(400, 'HTTP credentials are not supported by the cloud storage picker.', instanceUri, 'Bad Request'),
        auth.rateLimit,
        extraHeaders
      );
    }

    const maxBytes = Math.min(URL_IMPORT_MAX_BYTES, maxFileBytes(planOfCaller(auth.user)));
    const adapter = createStorageAdapter(credentials);
    const source = await adapter.downloadStream(key, { maxBytes });
    const body = await openBoundedNodeWebStream(source, {
      maxBytes,
      provider: credentials.type,
      signal: req.signal,
      deadlineMs: IMPORT_DEADLINE_MS,
      onDone: releaseSlotOnce,
    });

    if (!body) {
      releaseSlotOnce();
      return withRateLimitHeaders(
        createProblemDetailsResponse(400, 'The remote file is empty.', instanceUri, 'Bad Request'),
        auth.rateLimit,
        extraHeaders
      );
    }

    const filename = safeLeafFilenameOf(key);
    const response = new NextResponse(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...DOWNLOAD_SECURITY_HEADERS,
        'Content-Disposition': attachmentContentDisposition(filename),
        'X-Filename': encodeURIComponent(filename),
        'X-Accel-Buffering': 'no',
      },
    });
    streamHandedOff = true;
    return withRateLimitHeaders(response, auth.rateLimit, extraHeaders);
  } catch (error: unknown) {
    return withRateLimitHeaders(byosErrorResponse(error, instanceUri), auth.rateLimit, extraHeaders);
  } finally {
    if (!streamHandedOff) releaseSlotOnce();
  }
});
