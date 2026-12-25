import { NextResponse } from 'next/server';
import { DOWNLOAD_SECURITY_HEADERS, attachmentContentDisposition } from '@/lib/api/content-disposition';
import { bufferToBodyInit, compressResponse } from '@/lib/api/http-compression';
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

/** Builds a raw binary response for a finished synchronous conversion (Zero-Copy: avoids buffer duplication and base64). */
export function buildRawConversionResponse(a: ConversionAnswer): NextResponse {
  const { conversionResult, rateLimitHeaders } = a;
  return new NextResponse(bufferToBodyInit(conversionResult.buffer), {
    status: 200,
    headers: {
      'Content-Type': conversionResult.mimeType,
      'Content-Length': conversionResult.buffer.byteLength.toString(),
      ...DOWNLOAD_SECURITY_HEADERS,
      'Content-Disposition': attachmentContentDisposition(a.outFileName),
      'X-Conversion-Time-Ms': a.durationMs.toString(),
      'X-File-Id': a.fileId,
      ...frameMetadataHeaders(conversionResult),
      ...engineTraceHeaders(conversionResult),
      ...ocrTraceHeaders(conversionResult),
      ...droppedStreamsHeaders(conversionResult),
      ...conversionWarningsHeaders(conversionResult),
      ...rateLimitHeaders,
    },
  });
}

/** Negotiates HTTP compression (`zstd`/`br`/`gzip`) for compressible conversion responses above the threshold. */
export function compressConversionResponse(res: NextResponse | Response, req: Request): Promise<NextResponse | Response> {
  return compressResponse(res, req);
}

/** Builds a JSON response for a finished synchronous conversion, including a data URI for small outputs. */
export function buildJsonConversionResponse(a: ConversionAnswer): NextResponse {
  const { conversionResult, rateLimitHeaders } = a;
  const outputBuffer = conversionResult.buffer;
  const outputSize = conversionResult.size ?? outputBuffer.length;
  const dataUri =
    outputSize <= DATA_URI_MAX_BYTES && outputBuffer.length === outputSize
      ? `data:${conversionResult.mimeType};base64,${outputBuffer.toString('base64')}`
      : undefined;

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
      headers: rateLimitHeaders,
    }
  );
}
