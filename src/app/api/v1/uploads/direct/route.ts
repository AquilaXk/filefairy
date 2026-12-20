import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { fileSizeLimitProblem } from '@/lib/api/file-size-limit';
import type { User } from '@/lib/auth/types';
import { UPLOAD_PART_MAX_BYTES } from '@/lib/plan-limits';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { reserveSessionBudget, undoOpening } from '@/lib/api/upload-session-budget';
import { respondOnce } from '@/lib/api/with-idempotency';
import { MAX_PREGENERATED_PART_URLS, PART_URL_TTL_SECONDS } from '@/lib/storage/presign-limits';
import { storageProvider } from '@/lib/storage';

export const dynamic = 'force-dynamic';

const MIN_PART_SIZE = 5 * 1024 * 1024; // 5 MiB S3 minimum
/** A part goes through one request, so it holds at most what one request may carry (entry 137). */
const MAX_PART_SIZE = UPLOAD_PART_MAX_BYTES;
const MAX_PARTS_COUNT = 10000;

interface DirectUploadInitiateBody {
  filename?: string;
  mimeType?: string;
  totalSize?: number;
  partSize?: number;
  totalParts?: number;
}

/** The sentence for a requested part size under the smallest, in a file of more than one part: every part but the last must reach it. */
const PART_SIZE_TOO_SMALL = `"partSize" must be at least ${MIN_PART_SIZE / (1024 * 1024)} MiB unless the file fits in one part.`;

function computeChosenPartSize(totalSize: number, requestedPartSize?: number): number {
  if (requestedPartSize && requestedPartSize > 0) {
    return Math.min(requestedPartSize, MAX_PART_SIZE);
  }
  if (totalSize < MIN_PART_SIZE) {
    return Math.max(1, totalSize);
  }
  return MIN_PART_SIZE;
}

export const POST = admittingNewFiles(async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads/direct';

  // 1. Guard check: Authenticate and require 'convert:write' scope
  const auth = await validateApiAccess(req, { requiredUnits: 0, requiredScope: 'convert:write', allowSandbox: true });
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

  return withRateLimitHeaders(await postDirectUploadAuthorized(req, instanceUri, auth.user), auth.rateLimit);
});

function validateDirectUploadBody(
  body: DirectUploadInitiateBody,
  user: User,
  instanceUri: string
): { filename: string; mimeType: string; totalSize: number; chosenPartSize: number; totalParts: number } | { response: NextResponse } {
  const { filename, mimeType = 'application/octet-stream', totalSize } = body;

  if (!filename || typeof filename !== 'string' || filename.trim().length === 0) {
    return {
      response: createProblemDetailsResponse(
        400,
        'Missing or invalid "filename" in initiation payload.',
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'filename', reason: 'Must be a non-empty string.' }],
        { code: 'invalid_filename' }
      ),
    };
  }
  if (typeof mimeType !== 'string' || mimeType.trim().length === 0) {
    return {
      response: createProblemDetailsResponse(
        400,
        'Invalid "mimeType" in initiation payload.',
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'mimeType', reason: 'Must be a non-empty string.' }],
        { code: 'invalid_mime_type' }
      ),
    };
  }
  if (typeof totalSize !== 'number' || !Number.isSafeInteger(totalSize) || totalSize < 1) {
    return {
      response: createProblemDetailsResponse(
        400,
        'Missing or invalid "totalSize" in initiation payload.',
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'totalSize', reason: 'Must be a positive safe integer (>= 1).' }],
        { code: 'invalid_total_size' }
      ),
    };
  }

  const tooLarge = fileSizeLimitProblem(user, totalSize, instanceUri);
  if (tooLarge) return { response: tooLarge };

  if (body.partSize !== undefined && (typeof body.partSize !== 'number' || !Number.isSafeInteger(body.partSize) || body.partSize < 1)) {
    return {
      response: createProblemDetailsResponse(
        400,
        'Invalid "partSize" in initiation payload.',
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'partSize', reason: 'Must be a positive safe integer.' }],
        { code: 'invalid_part_size' }
      ),
    };
  }
  if (body.partSize !== undefined && body.partSize < MIN_PART_SIZE && totalSize > body.partSize) {
    return {
      response: createProblemDetailsResponse(
        400,
        PART_SIZE_TOO_SMALL,
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'partSize', reason: PART_SIZE_TOO_SMALL }],
        { code: 'invalid_part_size' }
      ),
    };
  }

  const chosenPartSize = computeChosenPartSize(totalSize, body.partSize);
  const totalParts = Math.max(1, Math.ceil(totalSize / chosenPartSize));
  if (totalParts > MAX_PARTS_COUNT) {
    return {
      response: createProblemDetailsResponse(
        400,
        `Calculated parts count ${totalParts} exceeds limit of ${MAX_PARTS_COUNT}. Please increase partSize.`,
        instanceUri,
        'Bad Request',
        undefined,
        undefined,
        [{ name: 'partSize', reason: `Calculated parts count exceeds ${MAX_PARTS_COUNT}.` }],
        { code: 'part_count_exceeded' }
      ),
    };
  }
  return { filename, mimeType, totalSize, chosenPartSize, totalParts };
}

async function postDirectUploadAuthorized(req: NextRequest, instanceUri: string, user: User) {
  // 2. Parse request body once so respondOnce can fingerprint without re-reading the body stream
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return createProblemDetailsResponse(400, 'Invalid JSON request body.', instanceUri, 'Bad Request', undefined, undefined, undefined, {
      code: 'invalid_json',
    });
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return createProblemDetailsResponse(
      400,
      'Expected a JSON object request body.',
      instanceUri,
      'Bad Request',
      undefined,
      undefined,
      undefined,
      { code: 'invalid_json' }
    );
  }

  return respondOnce(
    req,
    user.id,
    instanceUri,
    () => initiateDirectUploadSession(rawBody as DirectUploadInitiateBody, instanceUri, user),
    { parsedBody: rawBody, afterFailedRecord: 'keep-lock' }
  );
}

async function initiateDirectUploadSession(
  rawBody: DirectUploadInitiateBody,
  instanceUri: string,
  user: User
): Promise<NextResponse> {
  const auth = { user };
  const validated = validateDirectUploadBody(rawBody, auth.user, instanceUri);
  if ('response' in validated) return validated.response;
  const { filename, mimeType, totalSize, chosenPartSize, totalParts } = validated;

  const presignPart = storageProvider.generatePresignedUploadPartUrl?.bind(storageProvider);
  if (!presignPart) {
    return createProblemDetailsResponse(
      501,
      'The configured storage provider cannot issue presigned part URLs.',
      instanceUri,
      'Not Implemented'
    );
  }

  // 3. Reserve the declared size in the caller's upload budget, then initiate the multipart upload session
  const budget = await reserveSessionBudget(auth.user, totalSize, instanceUri);
  if ('refused' in budget) return budget.refused;
  const abort = (uploadId: string) => storageProvider.abortMultipartUpload(uploadId);
  let session;
  try {
    session = await storageProvider.initiateMultipartUpload(
      filename,
      mimeType,
      totalSize,
      auth.user.id,
      chosenPartSize
    );
    await budget.reservation.bind(session.uploadId, session.expiresAt);
  } catch (err: unknown) {
    await undoOpening(budget.reservation, session?.uploadId, abort);
    return (
      storageErrorResponse(err, instanceUri) ??
      createProblemDetailsResponse(
        400,
        err instanceof Error ? err.message : 'Failed to initiate the multipart upload.',
        instanceUri,
        'Bad Request'
      )
    );
  }

  // 4. Generate initial presigned part URLs (up to MAX_PREGENERATED_PART_URLS; later parts
  // are signed on demand via POST /api/v1/uploads?action=presign): object-store URLs for a
  // remote provider, URLs on this application for local storage
  const pregenLimit = Math.min(totalParts, MAX_PREGENERATED_PART_URLS);
  let parts;
  try {
    parts = await Promise.all(
      Array.from({ length: pregenLimit }, async (_, idx) => {
        const partNumber = idx + 1;
        const presigned = await presignPart(session.key, session.uploadId, partNumber, PART_URL_TTL_SECONDS);
        return {
          partNumber,
          uploadUrl: presigned.url,
          expiresAt: presigned.expiresAt,
        };
      })
    );
  } catch (err: unknown) {
    await undoOpening(budget.reservation, session.uploadId, abort);
    return (
      storageErrorResponse(err, instanceUri) ??
      createProblemDetailsResponse(500, 'Failed to presign the upload parts.', instanceUri, 'Internal Server Error')
    );
  }

  return NextResponse.json(
    {
      success: true,
      uploadId: session.uploadId,
      key: session.key,
      storageKey: session.key,
      partSize: chosenPartSize,
      totalParts,
      expiresAt: session.expiresAt,
      parts,
    },
    { status: 200 }
  );
}
