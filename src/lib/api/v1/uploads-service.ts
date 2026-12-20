import crypto from 'node:crypto';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import {
  LocalFsStorage,
  MULTIPART_MAX_PART_BYTES,
  MULTIPART_MAX_PARTS,
  MULTIPART_MAX_TOTAL_BYTES,
  objectStorage,
  storageProvider,
  type LocalMultipartSession,
} from '@/lib/storage';
import { tusEngine } from '@/lib/storage/tus-engine';
import { UnknownDeclaredFormatError, resolveDeclaredFormat } from '@/lib/storage/declared-format';
import type { UploadSessionInfo } from '@/lib/storage/types';
import { readObjectHeader } from '@/lib/storage/object-header';
import { assertNotSpoofedObject, spoofCheckRefusal } from '@/lib/security/file-guard';
import { recordCompletedUpload } from '@/lib/api/completed-upload';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { fileSizeLimitProblem, partBodyProblem } from '@/lib/api/file-size-limit';
import { planOfCaller } from '@/lib/plan-limits';
import type { User } from '@/lib/auth/types';
import type { UploadReservation } from '@/lib/api-keys/anonymous-upload-budget';
import { uploadSessionNotFoundResponse } from '@/lib/api/storage-error-response';
import { multipartUploadKey } from '@/lib/storage/key-namespace';
import { MAX_PREGENERATED_PART_URLS, PART_URL_TTL_SECONDS } from '@/lib/storage/presign-limits';
import { closeSessionBudget, reserveSessionBudget, resumeActiveSessionBudget, undoOpening } from '@/lib/api/upload-session-budget';
import { forgetUploadParts, receivePart, type PartStore } from '@/lib/storage/part-admission';
import { declaredPartBytes, partFailureResponse } from '@/lib/api/part-response';
import {
  LOCAL_KEY_RANDOM_BYTES,
  TUS_RESUMABLE_VERSION,
  checkTusVersion,
  computeChosenPartSize,
  parseStrictUploadLength,
  presignPartBodyProblem,
  type AbortUploadBody,
  type CompleteUploadBody,
  type InitiateUploadBody,
  type PresignPartBody,
} from './uploads-validation';
import {
  createTusHeaders,
  creationChunkErrorResponse,
  patchChunkErrorResponse,
  tusCreationErrorResponse,
  tusProblemResponse,
  uploadActionErrorResponse,
} from './uploads-response';

/**
 * The caller's own session on local disk. An id this store did not generate, a missing session and
 * another user's session are all undefined, so each is answered like a missing one.
 */
async function findOwnLocalSession(uploadId: unknown, userId: string): Promise<LocalMultipartSession | undefined> {
  if (!(objectStorage instanceof LocalFsStorage)) return undefined;
  const session = await objectStorage.getMultipartSession(uploadId);
  return session?.ownerUserId === userId ? session : undefined;
}

/** The part operations of local storage in the shape the part ledger takes. */
function localPartStore(storage: LocalFsStorage): PartStore {
  return {
    getUploadedParts: (uploadId) => storage.listPartSizes(uploadId),
    uploadPartStream: (uploadId, partNumber, stream, maxPartBytes) => storage.savePartStream(uploadId, partNumber, stream, maxPartBytes),
  };
}

async function handlePartUpload(
  req: NextRequest,
  searchParams: URLSearchParams,
  instanceUri: string,
  user: User
): Promise<Response> {
  const uploadId = searchParams.get('uploadId');
  const partNumberStr = searchParams.get('partNumber');

  if (!uploadId || !partNumberStr) {
    return createProblemDetailsResponse(400, 'Missing "uploadId" or "partNumber" query parameter.', instanceUri);
  }

  const partNumber = Number.parseInt(partNumberStr, 10);
  if (!Number.isFinite(partNumber) || partNumber < 1 || partNumber > MULTIPART_MAX_PARTS) {
    return createProblemDetailsResponse(
      400,
      `Invalid "partNumber". Must be an integer between 1 and ${MULTIPART_MAX_PARTS}.`,
      instanceUri
    );
  }

  const lengthProblem = partBodyProblem(req, instanceUri);
  if (lengthProblem) return lengthProblem;
  if (!req.body) {
    return createProblemDetailsResponse(400, 'Empty part payload body.', instanceUri);
  }

  // Against an object store the client PUTs each part straight to its presigned object-store URL;
  // only local storage receives parts through this application.
  if (!(objectStorage instanceof LocalFsStorage)) {
    return createProblemDetailsResponse(
      404,
      'Parts are uploaded directly to the object store through the presigned URLs.',
      instanceUri
    );
  }
  const session = await findOwnLocalSession(uploadId, user.id);
  if (!session) {
    return uploadSessionNotFoundResponse(instanceUri);
  }

  const budgetRefusal = await resumeActiveSessionBudget(uploadId, instanceUri, planOfCaller(user));
  if (budgetRefusal) return budgetRefusal;

  // Parts sent at once are held together to the declared size, as on the other part routes (entry 137).
  try {
    const part = await receivePart(
      localPartStore(objectStorage),
      {
        uploadId,
        partNumber,
        declaredBytes: declaredPartBytes(req.headers),
        totalSize: session.totalSize ?? MULTIPART_MAX_TOTAL_BYTES,
        maxPartBytes: MULTIPART_MAX_PART_BYTES,
      },
      req.body
    );
    return NextResponse.json({ success: true, part });
  } catch (error: unknown) {
    return partFailureResponse(error, instanceUri);
  }
}

/** An opening in progress: its budget reservation, and the session once the store made it. */
interface Opening {
  reservation: UploadReservation;
  uploadId?: string;
}

interface OpenParams {
  filename: string;
  mimeType: string;
  totalSize: number;
  chosenPartSize: number;
  pregenLimit: number;
  userId: string;
}

async function openRemoteUpload(
  { filename, mimeType, totalSize, chosenPartSize, pregenLimit, userId }: OpenParams,
  opening: Opening
): Promise<Response> {
  const remoteSession = await storageProvider.initiateMultipartUpload(filename, mimeType, totalSize, userId, chosenPartSize);
  opening.uploadId = remoteSession.uploadId;
  await opening.reservation.bind(remoteSession.uploadId, remoteSession.expiresAt);
  const remoteUrls = await Promise.all(
    Array.from({ length: pregenLimit }, async (_, idx) =>
      storageProvider.generatePresignedUploadPartUrl!(remoteSession.key, remoteSession.uploadId, idx + 1, PART_URL_TTL_SECONDS)
    )
  );
  const parts = remoteUrls.map((p, idx) => ({
    partNumber: idx + 1,
    uploadUrl: p.url,
    expiresAt: p.expiresAt,
  }));
  return NextResponse.json({
    success: true,
    uploadId: remoteSession.uploadId,
    key: remoteSession.key,
    storageKey: remoteSession.key,
    partSize: remoteSession.partSize,
    totalParts: remoteSession.totalParts,
    expiresAt: remoteSession.expiresAt,
    parts,
    presignedUrls: remoteUrls,
  });
}

async function openLocalUpload(
  { filename, mimeType, totalSize, chosenPartSize, totalParts, pregenLimit, userId }: OpenParams & { totalParts: number },
  opening: Opening
): Promise<Response> {
  if (!(objectStorage instanceof LocalFsStorage)) {
    throw new Error('Multipart uploads need local storage or an object store that presigns part URLs.');
  }
  const safeFilename = path.basename(filename);
  const uniqueKey = multipartUploadKey(
    userId,
    `${Date.now()}_${crypto.randomBytes(LOCAL_KEY_RANDOM_BYTES).toString('hex')}_${safeFilename}`
  );
  const session = await objectStorage.createMultipart(
    uniqueKey,
    { contentType: mimeType, filename: safeFilename },
    { ownerUserId: userId, totalSize }
  );
  opening.uploadId = session.uploadId;
  await opening.reservation.bind(session.uploadId, session.expiresAt);

  const presignedUrls = await Promise.all(
    Array.from({ length: pregenLimit }, (_, idx) =>
      objectStorage.presignPart(session.key, session.uploadId, idx + 1, PART_URL_TTL_SECONDS)
    )
  );

  const parts = presignedUrls.map((p, idx) => ({
    partNumber: idx + 1,
    uploadUrl: p.url,
    expiresAt: p.expiresAt,
  }));

  return NextResponse.json({
    success: true,
    uploadId: session.uploadId,
    key: session.key,
    storageKey: session.key,
    partSize: chosenPartSize,
    totalParts,
    expiresAt: session.expiresAt,
    parts,
    presignedUrls,
  });
}

async function handleInitiateUpload(req: NextRequest, instanceUri: string, user: User): Promise<Response> {
  const userId = user.id;
  const body: InitiateUploadBody = await req.json().catch(() => ({}));
  const { filename, mimeType = 'application/octet-stream', totalSize } = body;

  if (!filename || typeof filename !== 'string' || filename.trim().length === 0) {
    return createProblemDetailsResponse(400, 'Missing or invalid "filename" in request body.', instanceUri);
  }
  if (typeof totalSize !== 'number' || !Number.isSafeInteger(totalSize) || totalSize < 1) {
    return createProblemDetailsResponse(400, 'Missing or invalid "totalSize" in request body.', instanceUri);
  }

  const tooLarge = fileSizeLimitProblem(user, totalSize, instanceUri);
  if (tooLarge) return tooLarge;

  const chosenPartSize = computeChosenPartSize(totalSize, body.partSize);
  const totalParts = Math.max(1, Math.ceil(totalSize / chosenPartSize));
  if (totalParts > MULTIPART_MAX_PARTS) {
    return createProblemDetailsResponse(
      400,
      `Total parts count ${totalParts} exceeds limit of ${MULTIPART_MAX_PARTS}. Please increase partSize.`,
      instanceUri
    );
  }

  const pregenLimit = Math.min(totalParts, MAX_PREGENERATED_PART_URLS);

  const budget = await reserveSessionBudget(user, totalSize, instanceUri);
  if ('refused' in budget) return budget.refused;
  const opening: Opening = { reservation: budget.reservation };
  try {
    if (storageProvider.kind === 'remote' && storageProvider.generatePresignedUploadPartUrl) {
      return await openRemoteUpload({ filename, mimeType, totalSize, chosenPartSize, pregenLimit, userId }, opening);
    }
    return await openLocalUpload({ filename, mimeType, totalSize, chosenPartSize, totalParts, pregenLimit, userId }, opening);
  } catch (error) {
    await undoOpening(budget.reservation, opening.uploadId, (uploadId) => storageProvider.abortMultipartUpload?.(uploadId));
    throw error;
  }
}

async function refuseSpoofedRemoteUpload(
  key: string,
  session: Pick<UploadSessionInfo, 'filename' | 'mimeType' | 'totalSize'>,
  instanceUri: string
): Promise<Response | undefined> {
  const header = await readObjectHeader(storageProvider, key);
  if (!header) {
    await storageProvider.deleteObject(key);
    return createProblemDetailsResponse(500, 'Assembled file not found in storage. Operation failed closed.', instanceUri);
  }
  try {
    await assertNotSpoofedObject(
      storageProvider,
      key,
      session.totalSize,
      header,
      resolveDeclaredFormat(session.filename, session.mimeType),
      session.filename
    );
    return undefined;
  } catch (error: unknown) {
    await storageProvider.deleteObject(key);
    if (error instanceof UnknownDeclaredFormatError) throw error;
    const spoofed = spoofCheckRefusal(error);
    return createProblemDetailsResponse(
      422,
      error instanceof Error ? error.message : 'File content magic bytes mismatch.',
      instanceUri,
      undefined,
      undefined,
      undefined,
      undefined,
      spoofed ? { code: spoofed.code } : undefined
    );
  }
}

async function completeRemoteUpload(body: CompleteUploadBody, instanceUri: string, userId: string): Promise<Response> {
  const { uploadId, key, parts, expectedSize } = body;
  if (typeof uploadId !== 'string' || !uploadId || !Array.isArray(parts) || parts.length === 0) {
    return createProblemDetailsResponse(400, 'Missing "uploadId" or "parts" array in complete payload.', instanceUri);
  }
  const session = await storageProvider.getUploadSession?.(uploadId);
  if (session?.ownerUserId !== userId) {
    return uploadSessionNotFoundResponse(instanceUri);
  }
  if (key !== undefined && key !== session.key) {
    return createProblemDetailsResponse(400, '"key" does not belong to this upload session.', instanceUri);
  }
  if (expectedSize !== undefined && expectedSize !== session.totalSize) {
    return createProblemDetailsResponse(400, '"expectedSize" does not match the size declared at initiation.', instanceUri);
  }

  const completed = await storageProvider.completeMultipartUpload(uploadId, parts);
  await closeSessionBudget(uploadId, 'completed');
  const stored = await storageProvider.stat(completed.key);
  if (stored?.size !== session.totalSize) {
    await storageProvider.deleteObject(completed.key);
    return createProblemDetailsResponse(
      400,
      `Uploaded size ${stored?.size ?? 'unknown'} bytes does not match the declared totalSize ${session.totalSize} bytes.`,
      instanceUri
    );
  }
  const spoofed = await refuseSpoofedRemoteUpload(completed.key, session, instanceUri);
  if (spoofed) return spoofed;
  const unrecorded = await recordCompletedUpload(storageProvider, completed.key, instanceUri);
  if (unrecorded) return unrecorded;
  return NextResponse.json({
    success: true,
    location: `/api/storage/file/${encodeURIComponent(completed.key)}`,
    key: completed.key,
    storageKey: completed.key,
    size: stored.size,
    etag: completed.etag,
  });
}

async function completeLocalUpload(body: CompleteUploadBody, instanceUri: string, userId: string): Promise<Response> {
  const { uploadId, parts, expectedSize } = body;
  if (!uploadId || !Array.isArray(parts) || parts.length === 0) {
    return createProblemDetailsResponse(400, 'Missing "uploadId" or "parts" array in complete payload.', instanceUri);
  }
  const session = await findOwnLocalSession(uploadId, userId);
  if (!session) {
    return uploadSessionNotFoundResponse(instanceUri);
  }
  if (expectedSize !== undefined && expectedSize !== session.totalSize) {
    return createProblemDetailsResponse(400, '"expectedSize" does not match the size declared at initiation.', instanceUri);
  }

  const completedObject = await objectStorage.completeMultipart(session.key, session.uploadId, parts);
  forgetUploadParts(session.uploadId);
  await closeSessionBudget(session.uploadId, 'completed');

  const unrecorded = await recordCompletedUpload(storageProvider, completedObject.key, instanceUri);
  if (unrecorded) return unrecorded;
  return NextResponse.json({
    success: true,
    location: `/api/storage/file/${encodeURIComponent(completedObject.key)}`,
    key: completedObject.key,
    storageKey: completedObject.key,
    size: completedObject.size,
    etag: completedObject.etag,
  });
}

async function handleCompleteUpload(req: NextRequest, instanceUri: string, userId: string): Promise<Response> {
  const body: CompleteUploadBody = await req.json().catch(() => ({}));
  if (storageProvider.kind === 'remote') {
    return completeRemoteUpload(body, instanceUri, userId);
  }
  return completeLocalUpload(body, instanceUri, userId);
}

async function handleAbortUpload(req: NextRequest, instanceUri: string, userId: string): Promise<Response> {
  const body: AbortUploadBody = await req.json().catch(() => ({}));
  const { uploadId } = body;
  if (typeof uploadId !== 'string' || !uploadId) {
    return createProblemDetailsResponse(400, 'Missing "uploadId" in abort payload.', instanceUri);
  }

  if (storageProvider.kind === 'remote') {
    const owner = await storageProvider.getUploadOwner?.(uploadId);
    if (!owner || owner !== userId) {
      return uploadSessionNotFoundResponse(instanceUri);
    }
    const abortedRemote = (await storageProvider.abortMultipartUpload?.(uploadId)) ?? false;
    await closeSessionBudget(uploadId, 'aborted');
    return NextResponse.json({ success: true, aborted: abortedRemote });
  }

  const session = await findOwnLocalSession(uploadId, userId);
  if (!session) {
    return uploadSessionNotFoundResponse(instanceUri);
  }
  const aborted = await objectStorage.abortMultipart(session.key, session.uploadId);
  forgetUploadParts(session.uploadId);
  await closeSessionBudget(session.uploadId, 'aborted');
  return NextResponse.json({ success: true, aborted });
}

async function handlePresignUploadPart(req: NextRequest, instanceUri: string, userId: string): Promise<Response> {
  const rawBody: unknown = await req.json().catch(() => ({}));
  const inputProblem = presignPartBodyProblem(rawBody);
  if (inputProblem) return createProblemDetailsResponse(400, inputProblem, instanceUri);
  const body = rawBody as PresignPartBody;

  const uploadId = body.uploadId as string;
  const partNumber = body.partNumber as number;
  const ttl = Math.min((body.expiresInSeconds as number | undefined) ?? PART_URL_TTL_SECONDS, PART_URL_TTL_SECONDS);

  if (storageProvider.kind === 'remote') {
    if (!storageProvider.getUploadSession || !storageProvider.generatePresignedUploadPartUrl) {
      return createProblemDetailsResponse(400, 'Storage provider does not support presigned part URLs.', instanceUri);
    }
    const session = await storageProvider.getUploadSession(uploadId);
    if (!session || session.ownerUserId !== userId) {
      return uploadSessionNotFoundResponse(instanceUri);
    }
    if (body.key !== undefined && body.key !== session.key) {
      return createProblemDetailsResponse(400, 'Key does not belong to this multipart upload session.', instanceUri);
    }
    const presigned = await storageProvider.generatePresignedUploadPartUrl(session.key, uploadId, partNumber, ttl);
    return NextResponse.json({ success: true, ...presigned });
  }

  if (!(objectStorage instanceof LocalFsStorage)) {
    return createProblemDetailsResponse(400, 'Storage provider does not support presigned part URLs.', instanceUri);
  }
  const session = await findOwnLocalSession(uploadId, userId);
  if (!session) {
    return uploadSessionNotFoundResponse(instanceUri);
  }
  if (body.key !== undefined && body.key !== session.key) {
    return createProblemDetailsResponse(400, 'Key does not belong to this multipart upload session.', instanceUri);
  }
  const presigned = await objectStorage.presignPart(session.key, session.uploadId, partNumber, ttl);
  return NextResponse.json({ success: true, ...presigned });
}

interface UploadAction {
  run: (req: NextRequest, searchParams: URLSearchParams, instanceUri: string, user: User) => Promise<Response>;
  /** The action works on an upload session the caller holds, so a missing file of the session means the session is gone. */
  sessionBound: boolean;
}

const UPLOAD_ACTIONS: ReadonlyMap<string, UploadAction> = new Map([
  ['part', { run: (req, searchParams, instanceUri, user) => handlePartUpload(req, searchParams, instanceUri, user), sessionBound: true }],
  ['initiate', { run: (req, _searchParams, instanceUri, user) => handleInitiateUpload(req, instanceUri, user), sessionBound: false }],
  ['presign', { run: (req, _searchParams, instanceUri, user) => handlePresignUploadPart(req, instanceUri, user.id), sessionBound: true }],
  ['complete', { run: (req, _searchParams, instanceUri, user) => handleCompleteUpload(req, instanceUri, user.id), sessionBound: true }],
  ['abort', { run: (req, _searchParams, instanceUri, user) => handleAbortUpload(req, instanceUri, user.id), sessionBound: true }],
]);

/** Executes an authorized POST /api/v1/uploads request (either multipart action or TUS 1.0 creation). */
export async function postUploadAuthorized(
  req: NextRequest,
  action: string | null,
  searchParams: URLSearchParams,
  instanceUri: string,
  user: User
): Promise<Response> {
  if (action) {
    const spec = UPLOAD_ACTIONS.get(action);
    if (!spec) return createProblemDetailsResponse(400, `Unsupported action "${action}".`, instanceUri);
    try {
      return await spec.run(req, searchParams, instanceUri, user);
    } catch (err: unknown) {
      return uploadActionErrorResponse(err, instanceUri, { sessionBound: spec.sessionBound });
    }
  }

  const versionMismatch = checkTusVersion(req);
  if (versionMismatch) return versionMismatch;

  const uploadLengthHeader = req.headers.get('upload-length');
  if (!uploadLengthHeader) {
    return tusProblemResponse(400, 'Missing required "Upload-Length" header.', instanceUri);
  }

  const uploadLength = parseStrictUploadLength(uploadLengthHeader);
  if (!Number.isSafeInteger(uploadLength) || uploadLength < 1) {
    return tusProblemResponse(400, 'Invalid "Upload-Length" header value.', instanceUri);
  }

  const tooLarge = fileSizeLimitProblem(user, uploadLength, instanceUri, { 'Tus-Resumable': TUS_RESUMABLE_VERSION });
  if (tooLarge) return tooLarge;

  const metadataHeader = req.headers.get('upload-metadata') || undefined;

  const budget = await reserveSessionBudget(user, uploadLength, instanceUri);
  if ('refused' in budget) {
    budget.refused.headers.set('Tus-Resumable', TUS_RESUMABLE_VERSION);
    return budget.refused;
  }
  let createdId: string | undefined;
  const takeBack = () => undoOpening(budget.reservation, createdId, (id) => tusEngine.terminateSession(id));

  try {
    const session = await tusEngine.createSession({
      uploadLength,
      metadataHeader,
      ownerUserId: user.id,
    });
    createdId = session.id;
    await budget.reservation.bind(session.id, session.expiresAt);

    const isTusSubpath = req.nextUrl?.pathname?.includes('/api/v1/uploads/tus');
    const basePath = isTusSubpath ? '/api/v1/uploads/tus' : '/api/v1/uploads';
    const location = `${basePath}/${session.id}`;

    let currentOffset = 0;
    let completedStorageKey: string | null = null;

    const hasBody =
      req.body !== null &&
      (req.headers.has('upload-checksum') ||
        req.headers.get('content-type')?.includes('application/offset+octet-stream') ||
        (req.headers.get('content-length') && req.headers.get('content-length') !== '0'));

    if (hasBody && req.body) {
      const checksumHeader = req.headers.get('upload-checksum');
      try {
        const chunkResult = await tusEngine.appendChunk(session.id, 0, req.body, checksumHeader);
        currentOffset = chunkResult.newOffset;
        if (chunkResult.isComplete) {
          completedStorageKey = chunkResult.session.key;
          await closeSessionBudget(session.id, 'completed');
        }
      } catch (err: unknown) {
        await takeBack();
        return creationChunkErrorResponse(err, instanceUri);
      }
    }

    const headers = createTusHeaders({
      Location: location,
      'Upload-Offset': String(currentOffset),
      'Upload-Expires': new Date(session.expiresAt).toUTCString(),
    });
    if (completedStorageKey) {
      headers.set('EasyConvert-Storage-Key', completedStorageKey);
      headers.set('X-Storage-Key', completedStorageKey);
    }

    return new NextResponse(null, { status: 201, headers });
  } catch (err: unknown) {
    await takeBack();
    return tusCreationErrorResponse(err, instanceUri);
  }
}

/** Handles an authorized TUS HEAD request for an upload session. */
export async function headUploadAuthorized(sessionId: string, userId: string): Promise<NextResponse> {
  const session = await tusEngine.getSession(sessionId);
  if (!session || (session.ownerUserId && session.ownerUserId !== userId)) {
    return new NextResponse('Upload Not Found', { status: 404, headers: createTusHeaders() });
  }

  const headers = createTusHeaders({
    'Upload-Offset': String(session.uploadOffset),
    'Upload-Length': String(session.uploadLength),
    'Upload-Expires': new Date(session.expiresAt).toUTCString(),
    'Cache-Control': 'no-store',
  });
  if (session.metadata) {
    headers.set('Upload-Metadata', session.metadata);
  }
  return new NextResponse(null, { status: 200, headers });
}

/** Handles an authorized TUS PATCH chunk upload request. */
export async function patchUploadAuthorized(
  req: NextRequest,
  sessionId: string,
  instanceUri: string,
  user: User
): Promise<Response> {
  const session = await tusEngine.getSession(sessionId);
  if (!session || (session.ownerUserId && session.ownerUserId !== user.id)) {
    return new NextResponse('Upload Not Found', { status: 404, headers: createTusHeaders() });
  }

  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/offset+octet-stream')) {
    return new NextResponse('Content-Type must be application/offset+octet-stream', {
      status: 415,
      headers: createTusHeaders(),
    });
  }

  const offsetHeader = req.headers.get('upload-offset');
  if (offsetHeader === null) {
    return tusProblemResponse(400, 'Missing required "Upload-Offset" header.', instanceUri);
  }

  const clientOffset = Number.parseInt(offsetHeader, 10);
  if (!Number.isFinite(clientOffset) || clientOffset < 0) {
    return tusProblemResponse(400, 'Invalid "Upload-Offset" header value.', instanceUri);
  }

  const checksumHeader = req.headers.get('upload-checksum');
  if (!req.body) {
    return tusProblemResponse(400, 'Empty PATCH payload body.', instanceUri);
  }

  const budgetRefusal = await resumeActiveSessionBudget(sessionId, instanceUri, planOfCaller(user), {
    'Tus-Resumable': TUS_RESUMABLE_VERSION,
  });
  if (budgetRefusal) return budgetRefusal;

  try {
    const result = await tusEngine.appendChunk(sessionId, clientOffset, req.body, checksumHeader);
    const headers = createTusHeaders({
      'Upload-Offset': String(result.newOffset),
      'Upload-Expires': new Date(result.session.expiresAt).toUTCString(),
    });
    if (result.isComplete) {
      headers.set('EasyConvert-Storage-Key', result.session.key);
      headers.set('X-Storage-Key', result.session.key);
      await closeSessionBudget(sessionId, 'completed');
    }
    return new NextResponse(null, { status: 204, headers });
  } catch (err: unknown) {
    return patchChunkErrorResponse(err, instanceUri);
  }
}

/** Handles an authorized TUS DELETE session termination request. */
export async function deleteUploadAuthorized(sessionId: string, userId: string): Promise<NextResponse> {
  const session = await tusEngine.getSession(sessionId);
  if (!session || (session.ownerUserId && session.ownerUserId !== userId)) {
    return new NextResponse('Upload Not Found', { status: 404, headers: createTusHeaders() });
  }

  const deleted = await tusEngine.terminateSession(sessionId);
  await closeSessionBudget(sessionId, 'aborted');
  if (!deleted) {
    return new NextResponse('Upload Not Found', { status: 404, headers: createTusHeaders() });
  }
  return new NextResponse(null, { status: 204, headers: createTusHeaders() });
}
