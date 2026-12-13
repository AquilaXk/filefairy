import { NextResponse } from 'next/server';
import {
  TusChecksumMismatchError,
  TusInvalidChecksumHeaderError,
  TusInvalidMetadataError,
  TusNotFoundError,
  TusOffsetMismatchError,
  TusUnsupportedChecksumAlgorithmError,
  TusUploadExceededLengthError,
} from '@/lib/storage/tus-engine';
import { UNKNOWN_FORMAT_PROBLEM_TYPE, UnknownDeclaredFormatError } from '@/lib/storage/declared-format';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { spoofRefusalProblem } from '@/lib/api/typed-failure-response';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { uploadErrorResponse, type UploadErrorContext } from '@/lib/api/part-response';

const TUS_VERSION = '1.0.0';

export function createTusHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers();
  headers.set('Tus-Resumable', TUS_VERSION);
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return headers;
}

export function tusProblemResponse(
  status: number,
  detail: string,
  instanceUri: string,
  title?: string,
  type?: string
): NextResponse {
  return createProblemDetailsResponse(status, detail, instanceUri, title, type, {
    'Tus-Resumable': TUS_VERSION,
  });
}

/** The one answer to an error of an upload action: the shared mapping of the upload routes, else the message of the error as a 400. */
export function uploadActionErrorResponse(err: unknown, instanceUri: string, context: UploadErrorContext): Response {
  if (err instanceof UnknownDeclaredFormatError) {
    return createProblemDetailsResponse(400, err.message, instanceUri, 'Unknown Format', UNKNOWN_FORMAT_PROBLEM_TYPE);
  }
  const storageProblem = uploadErrorResponse(err, instanceUri, context);
  if (storageProblem) return storageProblem;
  const message = err instanceof Error && err.message ? err.message : 'Error executing upload operation';
  return createProblemDetailsResponse(400, message, instanceUri);
}

/** The answer to a creation-with-upload whose first chunk the engine refused: its own status for a checksum mismatch, else a problem. */
export function creationChunkErrorResponse(err: unknown, instanceUri: string): Response {
  const tusHeaders = { 'Tus-Resumable': TUS_VERSION };
  if (err instanceof TusChecksumMismatchError) {
    return new NextResponse('Checksum Mismatch', { status: 460, headers: createTusHeaders() });
  }
  if (
    err instanceof TusInvalidChecksumHeaderError ||
    err instanceof TusUnsupportedChecksumAlgorithmError ||
    err instanceof TusUploadExceededLengthError
  ) {
    return createProblemDetailsResponse(400, err.message, instanceUri, undefined, undefined, tusHeaders);
  }
  if (err instanceof UnknownDeclaredFormatError) {
    return createProblemDetailsResponse(400, err.message, instanceUri, 'Unknown Format', UNKNOWN_FORMAT_PROBLEM_TYPE, tusHeaders);
  }
  const spoofProblem = spoofRefusalProblem(err, instanceUri, tusHeaders);
  if (spoofProblem) return spoofProblem;
  const storageProblem = storageErrorResponse(err, instanceUri, tusHeaders);
  if (storageProblem) return storageProblem;
  const message = err instanceof Error && err.message ? err.message : 'Error processing creation-with-upload chunk';
  return createProblemDetailsResponse(400, message, instanceUri, undefined, undefined, tusHeaders);
}

/** Maps a TUS session creation error into its problem response. */
export function tusCreationErrorResponse(err: unknown, instanceUri: string): Response {
  if (err instanceof TusInvalidMetadataError) {
    return tusProblemResponse(400, err.message, instanceUri);
  }
  const storageProblem = storageErrorResponse(err, instanceUri, { 'Tus-Resumable': TUS_VERSION });
  if (storageProblem) return storageProblem;
  const message = err instanceof Error && err.message ? err.message : 'Failed to initialize TUS upload session';
  return tusProblemResponse(500, message, instanceUri);
}

/** Maps a TUS PATCH chunk append error into its HTTP response. */
export function patchChunkErrorResponse(err: unknown, instanceUri: string): Response {
  if (err instanceof TusOffsetMismatchError) {
    return new NextResponse('Offset Mismatch', {
      status: 409,
      headers: createTusHeaders({ 'Upload-Offset': String(err.expectedOffset) }),
    });
  }
  if (err instanceof TusChecksumMismatchError) {
    return new NextResponse('Checksum Mismatch', { status: 460, headers: createTusHeaders() });
  }
  if (err instanceof TusNotFoundError) {
    return new NextResponse('Upload Not Found', { status: 404, headers: createTusHeaders() });
  }
  if (
    err instanceof TusInvalidChecksumHeaderError ||
    err instanceof TusUnsupportedChecksumAlgorithmError ||
    err instanceof TusUploadExceededLengthError
  ) {
    return tusProblemResponse(400, err.message, instanceUri);
  }
  if (err instanceof UnknownDeclaredFormatError) {
    return tusProblemResponse(400, err.message, instanceUri, 'Unknown Format', UNKNOWN_FORMAT_PROBLEM_TYPE);
  }
  const tusHeaders = { 'Tus-Resumable': TUS_VERSION };
  const spoofProblem = spoofRefusalProblem(err, instanceUri, tusHeaders);
  if (spoofProblem) return spoofProblem;
  const storageProblem = storageErrorResponse(err, instanceUri, tusHeaders);
  if (storageProblem) return storageProblem;
  const message = err instanceof Error && err.message ? err.message : 'Error processing TUS chunk upload';
  return tusProblemResponse(400, message, instanceUri);
}
