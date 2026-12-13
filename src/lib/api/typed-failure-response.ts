import type { NextResponse } from 'next/server';
import { HTTP_SERVICE_UNAVAILABLE } from '../refusal-codes';
import { spoofCheckRefusal } from '../security/file-guard';
import { maskServerText } from '../security/server-paths';
import { EngineMissingError, JOB_TIMEOUT_STATUS, typedFailureOf } from '../types';
import { createEngineUnavailableResponse, createProblemDetailsResponse } from './problem-details';

const HTTP_BAD_REQUEST_MIN = 400;
const HTTP_INTERNAL_SERVER_ERROR = 500;
export const INTERNAL_ERROR_DETAIL = 'Internal conversion error';
const PUBLIC_SERVER_STATUSES: ReadonlySet<number> = new Set([HTTP_SERVICE_UNAVAILABLE, JOB_TIMEOUT_STATUS]);

function isPublicFailureStatus(status: number | undefined): boolean {
  return (
    typeof status === 'number' &&
    Number.isFinite(status) &&
    ((status >= HTTP_BAD_REQUEST_MIN && status < HTTP_INTERNAL_SERVER_ERROR) || PUBLIC_SERVER_STATUSES.has(status))
  );
}

/**
 * Public failure reason returned by job status routes. Classified 4xx refusals, 503 engine unavailability,
 * 504 job timeouts, and explicit cancellations keep their masked message. Unclassified failures (`failedStatus === undefined`)
 * and explicit 500 server faults return `INTERNAL_ERROR_DETAIL` so raw engine banners or internal paths never leak.
 */
export function publicJobFailedReason(params: {
  state: string;
  failedReason: string | undefined;
  failedStatus: number | undefined;
  attemptsMade?: number;
}): string | undefined {
  const { state, failedReason, failedStatus, attemptsMade } = params;
  if (failedReason === undefined) return undefined;
  if (state === 'cancelled') return maskServerText(failedReason);
  if (isPublicFailureStatus(failedStatus)) return maskServerText(failedReason);
  const isUnclassifiedOrServerFault =
    state === 'failed' ||
    state === 'delayed' ||
    ((state === 'waiting' || state === 'active') && (attemptsMade ?? 0) > 0) ||
    (typeof failedStatus === 'number' && failedStatus >= HTTP_INTERNAL_SERVER_ERROR);
  return isUnclassifiedOrServerFault ? INTERNAL_ERROR_DETAIL : maskServerText(failedReason);
}

/**
 * Public failure text for an error caught during async tool execution: typed refusals, 503 unavailability,
 * and 504 timeouts keep their masked message, while unclassified crashes and 500 faults return `INTERNAL_ERROR_DETAIL`.
 */
export function publicErrorFailureMessage(error: unknown): string {
  const typed = typedFailureOf(error);
  if (typed && isPublicFailureStatus(typed.status)) {
    return maskServerText(error instanceof Error ? error.message : String(error));
  }
  return INTERNAL_ERROR_DETAIL;
}

/** The fields a typed failure adds to its problem (the engines a pair offers), declared by its class as `problemExtensions`. */
function problemExtensionsOf(error: unknown): Record<string, unknown> {
  const extensions = (error as { problemExtensions?: unknown } | null)?.problemExtensions;
  return typeof extensions === 'object' && extensions !== null ? (extensions as Record<string, unknown>) : {};
}

/**
 * The problem+json answer of an upload the spoof check turned away (a 400 `spoofed_file`, or the 422 of an encrypted package with its own
 * code), or undefined for any other error. Every route that holds a file to the format of its name answers a refusal through this.
 */
export function spoofRefusalProblem(error: unknown, instanceUri: string, headers?: Record<string, string>): NextResponse | undefined {
  const refusal = spoofCheckRefusal(error);
  if (!refusal) return undefined;
  return createProblemDetailsResponse(
    refusal.status,
    error instanceof Error ? error.message : String(error),
    instanceUri,
    refusal.title,
    undefined,
    headers,
    undefined,
    { code: refusal.code }
  );
}

/**
 * The problem+json answer of an error no named branch of a convert route handles. A typed failure is answered with the status and
 * code its class declares (the file is intact but encrypted or coded with a method no engine here decodes: 422), and a missing tool
 * with 503. A fault of the server, a 5xx a class declares or an untyped error, gets a generic detail, since it can carry sandbox
 * paths; the outcome line carries the error.
 */
export function typedFailureProblem(error: unknown, instanceUri: string, headers?: Record<string, string>): NextResponse {
  const typed = typedFailureOf(error);
  if (typed && error instanceof EngineMissingError && typed.status === HTTP_SERVICE_UNAVAILABLE) return createEngineUnavailableResponse(error, instanceUri, headers);
  if (typed && typed.status < HTTP_INTERNAL_SERVER_ERROR) {
    const detail = error instanceof Error ? error.message : String(error);
    return createProblemDetailsResponse(typed.status, detail, instanceUri, undefined, undefined, headers, undefined, { code: typed.code, ...problemExtensionsOf(error) });
  }
  return createProblemDetailsResponse(typed?.status ?? HTTP_INTERNAL_SERVER_ERROR, INTERNAL_ERROR_DETAIL, instanceUri, undefined, undefined, headers);
}
