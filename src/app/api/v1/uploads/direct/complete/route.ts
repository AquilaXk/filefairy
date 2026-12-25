import { NextRequest, NextResponse } from 'next/server';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { recordCompletedUpload } from '@/lib/api/completed-upload';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { uploadUnavailableResponse } from '@/lib/api/part-response';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { closeSessionBudget } from '@/lib/api/upload-session-budget';
import { respondOnce } from '@/lib/api/with-idempotency';
import { storageProvider } from '@/lib/storage';
import { StorageNotFoundError, StorageServiceError } from '@/lib/storage/adapters/adapter-interface';
import { NO_SUCH_UPLOAD_CODE } from '@/lib/storage/adapters/s3';
import { readObjectHeader } from '@/lib/storage/object-header';
import { forgetUploadParts } from '@/lib/storage/part-admission';
import { digestOfPartList, recallUploadCompletion, rememberUploadCompletion } from '@/lib/storage/upload-completion';
import { isUploadIdShape } from '@/lib/storage/upload-id';
import { assertNotSpoofedObject } from '@/lib/security/file-guard';
import { formatSafeLogError } from '@/lib/security/redact';
import { UNKNOWN_FORMAT_PROBLEM_TYPE, UnknownDeclaredFormatError, resolveDeclaredFormat } from '@/lib/storage/declared-format';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/v1/uploads/direct/complete');

export const dynamic = 'force-dynamic';

interface DirectUploadCompleteBody {
  uploadId?: string;
  parts?: Array<{ partNumber: number; etag: string }>;
}

function internalError(instanceUri: string) {
  return createProblemDetailsResponse(500, 'Storage operation error', instanceUri, 'Internal Server Error');
}

/** Deletes a rejected assembled object; a response is returned only when the store fails the delete. */
async function purgeAssembled(key: string, instanceUri: string) {
  try {
    await storageProvider.deleteObject(key);
    return undefined;
  } catch (err: unknown) {
    return storageErrorResponse(err, instanceUri) ?? internalError(instanceUri);
  }
}

export async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/v1/uploads/direct/complete';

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

  return withRateLimitHeaders(await postDirectCompleteAuthorized(req, instanceUri, auth.user.id), auth.rateLimit);
}

function isNoSuchUploadError(error: unknown): boolean {
  return error instanceof StorageServiceError && error.code === NO_SUCH_UPLOAD_CODE;
}

function directCompleteJsonResponse(completedObject: { location: string; key: string; size: number; etag: string }): NextResponse {
  return NextResponse.json(
    {
      success: true,
      location: completedObject.location,
      key: completedObject.key,
      size: completedObject.size,
      etag: completedObject.etag,
      storageKey: completedObject.key,
    },
    { status: 200 }
  );
}

async function recallCompletedDirectUpload(
  uploadId: string,
  userId: string,
  parts: Array<{ partNumber: number; etag: string }>,
  instanceUri: string
): Promise<NextResponse | null> {
  if (!isUploadIdShape(uploadId)) return null;
  let completion;
  try {
    completion = await recallUploadCompletion(uploadId);
  } catch (error) {
    log.error('[v1/uploads/direct/complete] Could not read the receipt of a completed upload:', { error: formatSafeLogError(error) });
    return uploadUnavailableResponse(instanceUri);
  }
  if (!completion || completion.ownerUserId !== userId) return null;
  try {
    if (!(await storageProvider.stat(completion.result.key))) return null;
  } catch (error) {
    if (error instanceof StorageNotFoundError) return null;
    const mapped = storageErrorResponse(error, instanceUri);
    if (mapped) return mapped;
    log.error('[v1/uploads/direct/complete] Could not verify the completed upload object:', { error: formatSafeLogError(error) });
    return uploadUnavailableResponse(instanceUri);
  }
  if (completion.partsDigest !== digestOfPartList(parts)) {
    return createProblemDetailsResponse(
      400,
      'This upload was already completed with a different parts list.',
      instanceUri,
      'Bad Request'
    );
  }
  return directCompleteJsonResponse(completion.result);
}

async function postDirectCompleteAuthorized(req: NextRequest, instanceUri: string, userId: string) {
  // 2. Parse payload once for respondOnce fingerprinting
  const body: DirectUploadCompleteBody = await req.json().catch(() => ({}));
  const { uploadId, parts } = body;

  if (!uploadId || typeof uploadId !== 'string' || uploadId.trim().length === 0) {
    return createProblemDetailsResponse(
      400,
      'Missing or invalid "uploadId" in complete payload.',
      instanceUri,
      'Bad Request',
      undefined,
      undefined,
      [{ name: 'uploadId', reason: 'Must be a non-empty string.' }],
      { code: 'invalid_upload_id' }
    );
  }

  if (!Array.isArray(parts) || parts.length === 0) {
    return createProblemDetailsResponse(
      400,
      'Missing or invalid "parts" array in complete payload.',
      instanceUri,
      'Bad Request',
      undefined,
      undefined,
      [{ name: 'parts', reason: 'Must be a non-empty array of uploaded parts.' }],
      { code: 'invalid_parts' }
    );
  }

  if (!isUploadIdShape(uploadId)) {
    return finishDirectUploadCompletion(uploadId, parts, instanceUri, userId);
  }

  return respondOnce(
    req,
    `${userId}:${uploadId}`,
    instanceUri,
    () => finishDirectUploadCompletion(uploadId, parts, instanceUri, userId),
    { parsedBody: body, afterFailedRecord: 'release' }
  );
}

async function finishDirectUploadCompletion(
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>,
  instanceUri: string,
  userId: string
): Promise<NextResponse> {
  const auth = { user: { id: userId } };

  if (!storageProvider.getUploadSession) {
    return createProblemDetailsResponse(
      501,
      'The configured storage provider does not support upload sessions.',
      instanceUri,
      'Not Implemented'
    );
  }

  // 3. Session & Ownership validation (fail-closed against cross-user discovery)
  let session;
  try {
    session = await storageProvider.getUploadSession(uploadId);
  } catch (err: unknown) {
    return storageErrorResponse(err, instanceUri) ?? internalError(instanceUri);
  }
  if (!session) {
    const recalled = await recallCompletedDirectUpload(uploadId, auth.user.id, parts, instanceUri);
    if (recalled) return recalled;
    return createProblemDetailsResponse(
      404,
      `Upload session "${uploadId}" not found or has expired.`,
      instanceUri,
      'Not Found'
    );
  }

  // A session without an owner belongs to server-side code, never to a caller.
  if (session.ownerUserId !== auth.user.id) {
    return createProblemDetailsResponse(
      404,
      `Upload session "${uploadId}" not found.`,
      instanceUri,
      'Not Found'
    );
  }

  const sessionFilename = session.filename;
  const sessionMimeType = session.mimeType;

  // 4. Assemble multipart stream
  let completedObject: Awaited<ReturnType<typeof storageProvider.completeMultipartUpload>>;
  try {
    completedObject = await storageProvider.completeMultipartUpload(uploadId, parts);
  } catch (err: unknown) {
    if (isNoSuchUploadError(err)) {
      const recalled = await recallCompletedDirectUpload(uploadId, auth.user.id, parts, instanceUri);
      if (recalled) return recalled;
    }
    const message = err instanceof Error && err.message ? err.message : 'Failed to complete multipart assembly.';
    return (
      storageErrorResponse(err, instanceUri) ??
      createProblemDetailsResponse(400, message, instanceUri, 'Bad Request')
    );
  }
  forgetUploadParts(uploadId);
  await closeSessionBudget(uploadId, 'completed');

  // Parts can reach the store past this application's size limits, and parts stored side by side
  // can add up to more than was declared, so the assembled object must be exactly the declared size.
  if (completedObject.size !== session.totalSize) {
    const purged = await purgeAssembled(completedObject.key, instanceUri);
    if (purged) return purged;
    return createProblemDetailsResponse(
      400,
      `Uploaded size ${completedObject.size} bytes does not match the declared totalSize ${session.totalSize} bytes.`,
      instanceUri,
      'Bad Request'
    );
  }

  // 5. Verify magic bytes on the assembled object (first 64 KiB)
  let header: Buffer | null;
  try {
    header = await readObjectHeader(storageProvider, completedObject.key);
  } catch (err: unknown) {
    return storageErrorResponse(err, instanceUri) ?? internalError(instanceUri);
  }
  if (!header) {
    const purged = await purgeAssembled(completedObject.key, instanceUri);
    if (purged) return purged;
    return createProblemDetailsResponse(
      500,
      'Assembled file not found in storage. Operation failed closed.',
      instanceUri,
      'Internal Server Error'
    );
  }

  try {
    const declaredFormat = resolveDeclaredFormat(sessionFilename, sessionMimeType);
    await assertNotSpoofedObject(storageProvider, completedObject.key, session.totalSize, header, declaredFormat, sessionFilename);
  } catch (err: unknown) {
    // Purge the assembled object immediately: it matches no declared format
    const purged = await purgeAssembled(completedObject.key, instanceUri);
    if (purged) return purged;

    if (err instanceof UnknownDeclaredFormatError) {
      return createProblemDetailsResponse(
        400,
        err.message,
        instanceUri,
        'Unknown Format',
        UNKNOWN_FORMAT_PROBLEM_TYPE
      );
    }

    const errorMessage = err instanceof Error ? err.message : 'File content magic bytes mismatch.';
    return createProblemDetailsResponse(
      422,
      errorMessage,
      instanceUri,
      'Unprocessable Entity'
    );
  }

  const unrecorded = await recordCompletedUpload(storageProvider, completedObject.key, instanceUri);
  if (unrecorded) return unrecorded;

  await rememberUploadCompletion(uploadId, {
    ownerUserId: auth.user.id,
    partsDigest: digestOfPartList(parts),
    result: completedObject,
  }).catch((err: unknown) => {
    log.warn('[v1/uploads/direct/complete] Could not keep completion receipt; retries rely on Idempotency-Key:', { error: formatSafeLogError(err) });
  });

  return directCompleteJsonResponse(completedObject);
}
