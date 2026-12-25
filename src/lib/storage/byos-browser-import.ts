import path from 'node:path';
import type { NextResponse } from 'next/server';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { deadlineErrorResponse } from '@/lib/api/sync-deadline';
import { JobTimeoutError, RequestAbortedError } from '@/lib/types';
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
import { createLogger } from '../logger';

const log = createLogger('storage/byos-browser-import');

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

export interface BoundedNodeWebStreamOptions {
  maxBytes: number;
  provider: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  onDone?: () => void;
}

function chunkBytes(raw: unknown): Uint8Array {
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === 'string') return Buffer.from(raw);
  return Buffer.from(raw as Uint8Array);
}

function abortReasonOf(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new RequestAbortedError();
}

/**
 * Wraps a provider download as a pull-driven Web stream without buffering the whole file: one chunk is read per
 * consumer pull, the byte ceiling and deadline are enforced across the stream, and cancellation, abort or a timeout
 * destroys the source. The first chunk is read eagerly so an empty object still answers 400 before headers are sent;
 * `null` means the source ended with no bytes. `onDone` runs once when the stream finishes, fails or is cancelled.
 */
export async function openBoundedNodeWebStream(
  stream: NodeJS.ReadableStream,
  options: BoundedNodeWebStreamOptions
): Promise<ReadableStream<Uint8Array> | null> {
  const { maxBytes, provider, signal, deadlineMs, onDone } = options;
  const destroyable = stream as { destroy?: (error?: Error) => void };
  const iterator = stream[Symbol.asyncIterator]();
  let abortReason: Error | undefined;
  let total = 0;
  let finished = false;
  let cleanedUp = false;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const onAbort = (): void => {
    const reason = abortReason ?? abortReasonOf(signal);
    abortReason = reason;
    destroyable.destroy?.(reason);
    failStream(reason);
  };

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (deadlineTimer) clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
    onDone?.();
  };

  function closeStream(): void {
    if (finished) return;
    finished = true;
    cleanup();
    bodyController?.close();
  }

  function failStream(error: unknown): void {
    if (finished) return;
    finished = true;
    cleanup();
    bodyController?.error(error);
  }

  if (signal?.aborted) {
    abortReason = abortReasonOf(signal);
    destroyable.destroy?.(abortReason);
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  if (deadlineMs !== undefined) {
    deadlineTimer = setTimeout(() => {
      if (abortReason) return;
      abortReason = new JobTimeoutError(deadlineMs);
      destroyable.destroy?.(abortReason);
      failStream(abortReason);
    }, deadlineMs);
    deadlineTimer.unref?.();
  }

  const readChunk = async (): Promise<Uint8Array | null> => {
    if (abortReason) throw abortReason;
    let next: IteratorResult<unknown>;
    try {
      next = await iterator.next();
    } catch (error) {
      if (abortReason) throw abortReason;
      throw error;
    }
    if (abortReason) throw abortReason;
    if (next.done) return null;
    const chunk = chunkBytes(next.value);
    total += chunk.byteLength;
    if (total > maxBytes) {
      destroyable.destroy?.();
      throw new StorageSizeLimitError(maxBytes, provider);
    }
    return chunk;
  };

  let pendingFirst: Uint8Array | null;
  try {
    pendingFirst = await readChunk();
  } catch (error) {
    finished = true;
    cleanup();
    destroyable.destroy?.();
    throw error;
  }
  if (pendingFirst === null) {
    closeStream();
    return null;
  }
  if (abortReason) {
    failStream(abortReason);
    throw abortReason;
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        bodyController = controller;
        if (abortReason) {
          failStream(abortReason);
          return;
        }
        try {
          if (pendingFirst !== null) {
            const chunk = pendingFirst;
            pendingFirst = null;
            controller.enqueue(chunk);
            return;
          }
          const chunk = await readChunk();
          if (chunk === null) {
            closeStream();
            return;
          }
          controller.enqueue(chunk);
        } catch (error) {
          failStream(error);
        }
      },
      cancel(reason) {
        if (!finished) {
          finished = true;
          cleanup();
        }
        destroyable.destroy?.(reason instanceof Error ? reason : undefined);
        try {
          void Promise.resolve(iterator.return?.()).catch(() => undefined);
        } catch {
          // The source iterator already ended.
        }
      },
    },
    { highWaterMark: 0 }
  );
}

/** Maps customer storage adapter errors to clean RFC 9457 Problem Details responses without leaking secrets. */
export function byosErrorResponse(error: unknown, instanceUri: string): NextResponse {
  const queue = queueErrorResponse(error, instanceUri);
  if (queue) return queue;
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
  log.error('[storage/byos]', { error: error });
  return createProblemDetailsResponse(500, 'Failed to access saved cloud storage.', instanceUri, 'Internal Server Error');
}
