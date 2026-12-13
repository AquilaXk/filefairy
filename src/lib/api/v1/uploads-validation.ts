import { NextRequest, NextResponse } from 'next/server';
import { MULTIPART_MAX_PART_BYTES, MULTIPART_MAX_PARTS } from '@/lib/storage';
import { PRESIGN_MAX_EXPIRES_SECONDS, PRESIGN_MIN_EXPIRES_SECONDS, SigV4SigningError, assertValidObjectKey } from '@/lib/storage/s3-sigv4';
import { createTusHeaders } from './uploads-response';

export const TUS_RESUMABLE_VERSION = '1.0.0';
export const MIN_PART_SIZE = 5 * 1024 * 1024; // 5 MiB
export const LOCAL_KEY_RANDOM_BYTES = 8;

export interface InitiateUploadBody {
  filename: string;
  mimeType?: string;
  totalSize: number;
  partSize?: number;
}

export interface CompleteUploadBody {
  uploadId: string;
  key?: string;
  parts: Array<{ partNumber: number; etag: string }>;
  expectedSize?: number;
}

export interface AbortUploadBody {
  uploadId: string;
}

export interface PresignPartBody {
  uploadId?: unknown;
  key?: unknown;
  partNumber?: unknown;
  expiresInSeconds?: unknown;
}

// Next.js 15 passes route params as a promise.
export interface UploadRouteParams {
  id?: string[];
}

export interface UploadRouteContext {
  params: Promise<UploadRouteParams>;
}

export function checkTusVersion(req: NextRequest): NextResponse | null {
  const clientVersion = req.headers.get('tus-resumable');
  if (clientVersion && clientVersion !== TUS_RESUMABLE_VERSION) {
    const headers = createTusHeaders({ 'Tus-Version': TUS_RESUMABLE_VERSION });
    return new NextResponse('Unsupported TUS version', { status: 412, headers });
  }
  return null;
}

export function computeChosenPartSize(totalSize: number, requestedPartSize?: number): number {
  let chosen = requestedPartSize || MIN_PART_SIZE;
  if (totalSize < MIN_PART_SIZE) {
    chosen = Math.max(1, totalSize);
  } else if (chosen < MIN_PART_SIZE) {
    chosen = MIN_PART_SIZE;
  }
  if (chosen > MULTIPART_MAX_PART_BYTES) {
    chosen = MULTIPART_MAX_PART_BYTES;
  }
  return chosen;
}

export function resolveSessionId(params?: UploadRouteParams): string | null {
  if (!params?.id || !Array.isArray(params.id) || params.id.length === 0) {
    return null;
  }
  if (params.id[0] === 'tus') {
    return params.id.length > 1 ? params.id[1] : null;
  }
  return params.id[0];
}

export function parseStrictUploadLength(raw: string): number {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
}

/**
 * Only starting an upload takes new disk space: a tus creation or `?action=initiate`. Parts, completion and abort of
 * a running upload go on while the disk is full; the abort frees space. The direct-upload routes this path also
 * serves check for themselves.
 */
export function isNewTusUpload(req: NextRequest): boolean {
  if (req.nextUrl?.pathname.includes('/direct')) return false;
  const action = req.nextUrl?.searchParams.get('action');
  return !action || action === 'initiate';
}

export function presignPartBodyProblem(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return 'Presign request body must be a JSON object.';
  }
  const body = rawBody as PresignPartBody;
  if (typeof body.uploadId !== 'string' || !body.uploadId) {
    return 'Missing required "uploadId" in presign payload.';
  }
  if (
    typeof body.partNumber !== 'number' ||
    !Number.isInteger(body.partNumber) ||
    body.partNumber < 1 ||
    body.partNumber > MULTIPART_MAX_PARTS
  ) {
    return `Invalid "partNumber". Must be an integer between 1 and ${MULTIPART_MAX_PARTS}.`;
  }
  if (
    body.expiresInSeconds !== undefined &&
    (typeof body.expiresInSeconds !== 'number' ||
      !Number.isInteger(body.expiresInSeconds) ||
      body.expiresInSeconds < PRESIGN_MIN_EXPIRES_SECONDS ||
      body.expiresInSeconds > PRESIGN_MAX_EXPIRES_SECONDS)
  ) {
    return `"expiresInSeconds" must be an integer between ${PRESIGN_MIN_EXPIRES_SECONDS} and ${PRESIGN_MAX_EXPIRES_SECONDS}.`;
  }
  if (body.key !== undefined) {
    if (typeof body.key !== 'string' || body.key.length === 0) {
      return 'Invalid "key" in presign payload.';
    }
    try {
      assertValidObjectKey(body.key);
    } catch (err: unknown) {
      if (err instanceof SigV4SigningError) return 'The "key" in the presign payload is not a valid object key.';
      throw err;
    }
  }
  return undefined;
}
