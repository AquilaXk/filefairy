import { NextResponse } from 'next/server';
import { readTrimmedEnv } from '@/lib/config/env-parse';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';

/** Response and request routing header carrying the deployment region identifier. */
export const REGION_HEADER = 'X-FileFairy-Region';

/** Machine-readable RFC 9457 error code returned when a request targets a different region. */
export const REGION_MISMATCH_CODE = 'region_mismatch';

/** RFC 9457 problem type for a mismatched `X-FileFairy-Region` request header. */
export const REGION_MISMATCH_PROBLEM_TYPE = `${PROBLEM_TYPE_BASE}region-mismatch`;

const HTTP_UNPROCESSABLE_ENTITY = 422;
const MAX_REGION_HEADER_LENGTH = 64;
const SAFE_REGION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Returns the configured deployment region (`DEPLOYMENT_REGION`), or undefined when unset. Edge-safe. */
export function getDeploymentRegion(): string | undefined {
  return readTrimmedEnv('DEPLOYMENT_REGION');
}

/** Returns the list of regions served by this deployment (single-element when configured, empty otherwise). */
export function getAvailableRegions(): string[] {
  const region = getDeploymentRegion();
  return region ? [region] : [];
}

/** Returns `{ 'X-FileFairy-Region': region }` when configured, or an empty header record when unset. */
export function regionResponseHeaders(): Record<string, string> {
  const region = getDeploymentRegion();
  return region ? { [REGION_HEADER]: region } : {};
}

/** Attaches `X-FileFairy-Region` onto an outgoing Response when `DEPLOYMENT_REGION` is configured. */
export function applyRegionHeader<T extends Response>(response: T): T {
  const region = getDeploymentRegion();
  if (region && !response.headers.has(REGION_HEADER)) {
    response.headers.set(REGION_HEADER, region);
  }
  return response;
}

export type RegionCheckResult =
  | { ok: true; region?: string }
  | {
      ok: false;
      requested: string;
      availableRegions: string[];
      detail: string;
    };

/**
 * Checks an incoming `X-FileFairy-Region` header against `DEPLOYMENT_REGION`.
 * Requests without the header always pass; requests that declare a region fail closed
 * unless it matches `DEPLOYMENT_REGION` (case-insensitively).
 */
export function checkRequestRegion(request: Pick<Request, 'headers'>): RegionCheckResult {
  const raw = request.headers.get(REGION_HEADER)?.trim();
  const configured = getDeploymentRegion();
  if (!raw) {
    return { ok: true, region: configured };
  }
  if (configured !== undefined && raw.toLowerCase() === configured.toLowerCase()) {
    return { ok: true, region: configured };
  }

  const safeRequested =
    raw.length <= MAX_REGION_HEADER_LENGTH && SAFE_REGION_PATTERN.test(raw)
      ? raw
      : '(invalid region)';
  const availableRegions = configured ? [configured] : [];
  const detail = configured
    ? `Requested region "${safeRequested}" is not served by this deployment (serving "${configured}").`
    : `Requested region "${safeRequested}" is not served by this deployment (no deployment region is configured).`;

  return {
    ok: false,
    requested: safeRequested,
    availableRegions,
    detail,
  };
}

/** Builds a fail-closed HTTP 422 RFC 9457 Problem Details response for a region mismatch. */
export function createRegionMismatchResponse(
  mismatch: Extract<RegionCheckResult, { ok: false }>,
  instanceUri: string
): NextResponse {
  return NextResponse.json(
    {
      type: REGION_MISMATCH_PROBLEM_TYPE,
      title: 'Region Mismatch',
      status: HTTP_UNPROCESSABLE_ENTITY,
      detail: mismatch.detail,
      instance: instanceUri,
      success: false,
      error: mismatch.detail,
      code: REGION_MISMATCH_CODE,
      availableRegions: mismatch.availableRegions,
    },
    {
      status: HTTP_UNPROCESSABLE_ENTITY,
      headers: {
        'Content-Type': 'application/problem+json',
        ...regionResponseHeaders(),
      },
    }
  );
}

/** Returns a 422 Problem Details response when `request` names a mismatched region, or null when allowed. */
export function guardRequestRegion(
  request: Pick<Request, 'headers'>,
  instanceUri: string
): NextResponse | null {
  const verdict = checkRequestRegion(request);
  return verdict.ok ? null : createRegionMismatchResponse(verdict, instanceUri);
}
