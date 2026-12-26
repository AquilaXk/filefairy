import type { Readable } from 'node:stream';
import { Readable as NodeReadable } from 'node:stream';
import { NextResponse } from 'next/server';
import { DOWNLOAD_SECURITY_HEADERS, attachmentContentDisposition } from '@/lib/api/content-disposition';
import { frameMetadataFields, frameMetadataHeaders } from '@/lib/api/frame-headers';
import { engineTraceFields, engineTraceHeaders, ocrTraceFields, ocrTraceHeaders } from '@/lib/api/engine-trace';
import { conversionWarningsFields, conversionWarningsHeaders } from '@/lib/api/conversion-warnings';
import { droppedStreamsFields, droppedStreamsHeaders } from '@/lib/api/dropped-streams';
import { payloadLimitStatus } from '@/lib/api/payload-limit';
import { deadlineErrorResponse } from '@/lib/api/sync-deadline';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { storageErrorResponse } from '@/lib/api/storage-error-response';
import { typedFailureProblem } from '@/lib/api/typed-failure-response';
import { createProblemDetailsResponse, createPdfPostprocessResponse } from '@/lib/api/problem-details';
import { DATA_URI_MAX_BYTES } from '@/lib/api/file-size-limit';
import { PresetStoreUnavailableError } from '@/lib/presets';
import type { dispatchSyncRouteConversion } from '@/lib/queue/wait-for-job';
import {
  ArchiveEntryCollisionError,
  PdfPostprocessError,
  WorkerOutputMissingError,
  WORKER_OUTPUT_MISSING_DETAIL,
} from '@/lib/types';

export interface ConversionAnswer {
  conversionResult: Awaited<ReturnType<typeof dispatchSyncRouteConversion>>;
  outFileName: string;
  durationMs: number;
  fileId: string;
  expiresAt?: number;
  downloadUrl: string;
  sourceFormat: string;
  targetFormat: string;
  rateLimitHeaders: Record<string, string>;
  /** Optional unread Node stream for large raw binary responses (`> DATA_URI_MAX_BYTES`) to avoid heap materialization. */
  rawStream?: Readable;
  /** Optional cleanup hook invoked once when `rawStream` completes, errors, or is cancelled. */
  onRawStreamCleanup?: () => Promise<void> | void;
}

export interface AsyncAcceptedPayload {
  jobId: string;
  sourceFormat: string;
  targetFormat: string;
  originalFilename: string;
  fileSize: number;
  createdAt: number;
  rateLimitHeaders: Record<string, string>;
}

/** Maps an unexpected conversion route error into its RFC 9457 problem response. */
export function errorResponseForConvert(
  err: unknown,
  instanceUri: string,
  rateLimitHeaders: Record<string, string>
): NextResponse {
  if (err instanceof PresetStoreUnavailableError) {
    return createProblemDetailsResponse(503, err.message, instanceUri, 'Service Unavailable', undefined, rateLimitHeaders);
  }
  const queueProblem = queueErrorResponse(err, instanceUri, rateLimitHeaders);
  if (queueProblem) return queueProblem;
  const deadlineProblem = deadlineErrorResponse(err, instanceUri, rateLimitHeaders);
  if (deadlineProblem) return deadlineProblem;
  if (err instanceof PdfPostprocessError) {
    return createPdfPostprocessResponse(err, instanceUri, rateLimitHeaders);
  }
  const storageProblem = storageErrorResponse(err, instanceUri, rateLimitHeaders);
  if (storageProblem) return storageProblem;
  if (err instanceof ArchiveEntryCollisionError) {
    return createProblemDetailsResponse(
      err.status,
      err.message,
      instanceUri,
      'Archive Entry Collision',
      undefined,
      rateLimitHeaders,
      undefined,
      { code: err.refusalCode }
    );
  }
  const limitStatus = payloadLimitStatus(err);
  if (limitStatus !== null) {
    // A stream decodes past a size limit, an image declares more pixels than allowed, or a WOFF2 passes the codec limits: 413.
    return createProblemDetailsResponse(
      limitStatus,
      err instanceof Error ? err.message : String(err),
      instanceUri,
      undefined,
      undefined,
      rateLimitHeaders
    );
  }
  if (err instanceof WorkerOutputMissingError) {
    // A server fault, not a verdict on the input: answer 500 without the worker's file name; the outcome line carries the error.
    return createProblemDetailsResponse(
      err.status,
      WORKER_OUTPUT_MISSING_DETAIL,
      instanceUri,
      'Internal Server Error',
      undefined,
      rateLimitHeaders
    );
  }
  return typedFailureProblem(err, instanceUri, rateLimitHeaders);
}

/** Builds a 202 Accepted response for a conversion handed off to the async queue. */
export function buildAsyncAcceptedResponse(payload: AsyncAcceptedPayload): NextResponse {
  return NextResponse.json(
    {
      success: true,
      status: 'accepted',
      jobId: payload.jobId,
      statusUrl: `/api/v1/jobs/${payload.jobId}`,
      location: `/api/v1/jobs/${payload.jobId}`,
      message: 'Conversion job accepted for asynchronous processing.',
      sourceFormat: payload.sourceFormat,
      targetFormat: payload.targetFormat,
      originalFilename: payload.originalFilename,
      fileSize: payload.fileSize,
      createdAt: payload.createdAt,
    },
    {
      status: 202,
      headers: {
        Location: `/api/v1/jobs/${payload.jobId}`,
        'Preference-Applied': 'respond-async',
        ...payload.rateLimitHeaders,
      },
    }
  );
}

interface StreamedResponseMeta {
  source: Readable;
  cleanupOnce: () => Promise<void>;
}

function createIdempotentCleanup(onCleanup?: () => Promise<void> | void): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => {
    if (!promise) {
      promise = Promise.resolve()
        .then(() => onCleanup?.())
        .catch(() => undefined);
    }
    return promise;
  };
}

function createLazyCleanupWebStream(meta: StreamedResponseMeta): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  const destroySource = (): void => {
    if (!meta.source.destroyed) meta.source.destroy();
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (!reader) {
            reader = NodeReadable.toWeb(meta.source).getReader() as ReadableStreamDefaultReader<Uint8Array>;
          }
          const next = await reader.read();
          if (cancelled) return;
          if (next.done) {
            await meta.cleanupOnce();
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        } catch (err) {
          destroySource();
          await meta.cleanupOnce();
          controller.error(err);
        }
      },
      async cancel(reason) {
        cancelled = true;
        destroySource();
        if (reader) {
          await reader.cancel(reason).catch(() => undefined);
        }
        await meta.cleanupOnce();
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Wraps a Node `Readable` into a pull-driven uncompressed streaming `NextResponse`
 * with deterministic cleanup on EOF, error, or cancel.
 */
export function createStreamedBinaryResponse(options: {
  source: Readable;
  size: number;
  headers: Record<string, string>;
  onCleanup?: () => Promise<void> | void;
}): NextResponse {
  const meta: StreamedResponseMeta = {
    source: options.source,
    cleanupOnce: createIdempotentCleanup(options.onCleanup),
  };
  return new NextResponse(createLazyCleanupWebStream(meta), {
    status: 200,
    headers: {
      ...options.headers,
      'Content-Length': String(options.size),
    },
  });
}

/** Zero-copy view of a Node `Buffer` as `Uint8Array<ArrayBuffer>` for Web `Response` bodies. */
export function bufferToBodyInit(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(buf);
}

/** Builds a raw binary response for a finished synchronous conversion (streams large payloads; zero-copy for buffered payloads). */
export function buildRawConversionResponse(a: ConversionAnswer): NextResponse {
  const { conversionResult, rateLimitHeaders } = a;
  const baseHeaders: Record<string, string> = {
    'Content-Type': conversionResult.mimeType,
    ...DOWNLOAD_SECURITY_HEADERS,
    'Content-Disposition': attachmentContentDisposition(a.outFileName),
    'X-Conversion-Time-Ms': String(Math.max(0, Math.round(a.durationMs))),
    'X-File-Id': a.fileId,
    ...frameMetadataHeaders(conversionResult),
    ...engineTraceHeaders(conversionResult),
    ...ocrTraceHeaders(conversionResult),
    ...droppedStreamsHeaders(conversionResult),
    ...conversionWarningsHeaders(conversionResult),
    ...rateLimitHeaders,
  };
  if (a.rawStream) {
    const outputSize = conversionResult.size ?? conversionResult.buffer.byteLength;
    return createStreamedBinaryResponse({
      source: a.rawStream,
      size: outputSize,
      headers: baseHeaders,
      onCleanup: a.onRawStreamCleanup,
    });
  }
  return new NextResponse(bufferToBodyInit(conversionResult.buffer), {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Length': conversionResult.buffer.byteLength.toString(),
    },
  });
}

/** Builds a JSON response for a finished synchronous conversion, including a data URI for small outputs. */
export function buildJsonConversionResponse(a: ConversionAnswer): NextResponse {
  const { conversionResult, rateLimitHeaders } = a;
  const outputSize = conversionResult.size ?? conversionResult.buffer.length;
  let dataUri: string | undefined;
  if (outputSize <= DATA_URI_MAX_BYTES) {
    const outputBuffer = conversionResult.buffer;
    if (outputBuffer.length === outputSize) {
      dataUri = `data:${conversionResult.mimeType};base64,${outputBuffer.toString('base64')}`;
    }
  }

  return NextResponse.json(
    {
      success: true,
      fileId: a.fileId,
      fileName: a.outFileName,
      sourceFormat: a.sourceFormat,
      targetFormat: a.targetFormat,
      mimeType: conversionResult.mimeType,
      size: outputSize,
      durationMs: a.durationMs,
      dataUri,
      downloadUrl: a.downloadUrl,
      expiresAt: a.expiresAt,
      ...frameMetadataFields(conversionResult),
      ...engineTraceFields(conversionResult),
      ...ocrTraceFields(conversionResult),
      ...droppedStreamsFields(conversionResult),
      ...conversionWarningsFields(conversionResult),
    },
    {
      status: 200,
      headers: {
        'X-Conversion-Time-Ms': String(Math.max(0, Math.round(a.durationMs))),
        ...rateLimitHeaders,
      },
    }
  );
}
