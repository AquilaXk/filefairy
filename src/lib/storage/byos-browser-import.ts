import path from 'node:path';
import type { NextResponse } from 'next/server';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { deadlineErrorResponse } from '@/lib/api/sync-deadline';
import {
  StorageAdapterError,
  StorageAuthenticationError,
  StorageInputError,
  StorageInvalidKeyError,
  StorageListingLimitError,
  StorageNotFoundError,
  StorageSizeLimitError,
  StorageSsrfError,
  StorageTimeoutError,
} from './adapters/adapter-interface';
import { CredentialsVaultPersistenceError } from './credentials-vault';

export const MAX_BYOS_LIST_FILES = 100;
export const MAX_BYOS_PREFIX_CHARS = 512;
export const MAX_BYOS_KEY_CHARS = 1024;
export const MAX_BYOS_CREDENTIAL_ID_CHARS = 128;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** True when a remote prefix or object key contains no control characters or traversal segments. */
export function isSafeRemotePathSegment(raw: string, maxChars: number): boolean {
  if (raw.length > maxChars || CONTROL_CHAR_RE.test(raw)) return false;
  const normalized = raw.replaceAll('\\', '/');
  const segments = normalized.split('/');
  return !segments.some((seg) => seg === '..' || seg === '.');
}

/** Sanitizes a leaf filename derived from a remote object key for safe browser download and File construction. */
export function safeLeafFilenameOf(remoteKey: string): string {
  const leaf = path.posix.basename(remoteKey.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!leaf || leaf === '.' || leaf === '..') return 'cloud_file.bin';
  return leaf.slice(0, 255);
}

/** Reads a Node readable stream into a Buffer while enforcing a hard `maxBytes` ceiling and abort signal. */
export async function readBoundedNodeStream(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  provider: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const destroyable = stream as { destroy?: (error?: Error) => void };
  const onAbort = () => {
    const reason = signal?.reason instanceof Error ? signal.reason : new Error('Aborted');
    destroyable.destroy?.(reason);
  };
  if (signal?.aborted) {
    onAbort();
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const rawChunk of stream) {
      if (signal?.aborted) {
        onAbort();
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      let chunk: Buffer;
      if (Buffer.isBuffer(rawChunk)) {
        chunk = rawChunk;
      } else if (typeof rawChunk === 'string') {
        chunk = Buffer.from(rawChunk);
      } else {
        chunk = Buffer.from(rawChunk as Uint8Array);
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        destroyable.destroy?.();
        throw new StorageSizeLimitError(maxBytes, provider);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    destroyable.destroy?.();
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : error;
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Maps customer storage adapter errors to clean RFC 9457 Problem Details responses without leaking secrets. */
export function byosErrorResponse(error: unknown, instanceUri: string): NextResponse {
  const deadline = deadlineErrorResponse(error, instanceUri);
  if (deadline) return deadline;
  if (error instanceof StorageSizeLimitError) {
    return createProblemDetailsResponse(413, error.message, instanceUri, 'Payload Too Large');
  }
  if (error instanceof StorageSsrfError) {
    return createProblemDetailsResponse(403, error.message, instanceUri, 'Forbidden');
  }
  if (error instanceof StorageNotFoundError) {
    return createProblemDetailsResponse(404, 'Remote file not found.', instanceUri, 'Not Found');
  }
  if (error instanceof StorageAuthenticationError) {
    return createProblemDetailsResponse(400, 'Saved storage credentials were rejected by the provider.', instanceUri, 'Bad Request');
  }
  if (
    error instanceof StorageInvalidKeyError ||
    error instanceof StorageListingLimitError ||
    error instanceof StorageInputError
  ) {
    return createProblemDetailsResponse(400, error.message, instanceUri, 'Bad Request');
  }
  if (error instanceof StorageTimeoutError) {
    return createProblemDetailsResponse(504, 'The remote storage service timed out.', instanceUri, 'Gateway Timeout');
  }
  if (error instanceof CredentialsVaultPersistenceError) {
    return createProblemDetailsResponse(503, error.message, instanceUri, 'Service Unavailable');
  }
  if (error instanceof StorageAdapterError) {
    return createProblemDetailsResponse(502, 'Could not read from the remote storage service.', instanceUri, 'Bad Gateway');
  }
  console.error('[storage/byos]', error);
  return createProblemDetailsResponse(500, 'Failed to access saved cloud storage.', instanceUri, 'Internal Server Error');
}
