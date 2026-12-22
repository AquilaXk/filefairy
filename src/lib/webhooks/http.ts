import type { NextRequest } from 'next/server';
import { createProblemDetailsResponse } from '../api/problem-details';

export const WEBHOOK_LOG_DEFAULT_LIMIT = 50;
export const WEBHOOK_LOG_MAX_LIMIT = 200;

function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

export function parseWebhookLogPagination(
  req: NextRequest,
  instanceUri: string
): { limit: number; offset: number } | { refusal: ReturnType<typeof createProblemDetailsResponse> } {
  const { searchParams } = new URL(req.url);
  const limit = parseBoundedInt(searchParams.get('limit'), WEBHOOK_LOG_DEFAULT_LIMIT, 1, WEBHOOK_LOG_MAX_LIMIT);
  if (limit === null) {
    return {
      refusal: createProblemDetailsResponse(
        400,
        `Invalid "limit" parameter: must be an integer between 1 and ${WEBHOOK_LOG_MAX_LIMIT}.`,
        instanceUri
      ),
    };
  }
  const offset = parseBoundedInt(searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) {
    return {
      refusal: createProblemDetailsResponse(400, 'Invalid "offset" parameter: must be a non-negative integer.', instanceUri),
    };
  }
  return { limit, offset };
}
