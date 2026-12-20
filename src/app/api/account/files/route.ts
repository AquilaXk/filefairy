import { NextRequest, NextResponse } from 'next/server';
import { dashboardRefusal, resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { DEFAULT_ACCOUNT_FILES_LIMIT, listAccountFilesPage, MAX_ACCOUNT_FILES_LIMIT } from '@/lib/dashboard/account-files';

export const dynamic = 'force-dynamic';

function parseOptionalInt(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export async function GET(req: NextRequest) {
  const caller = await resolveDashboardCaller(req, { action: 'list converted files', scope: 'storage:download' });
  if ('refused' in caller) return caller.refused;

  const { searchParams } = new URL(req.url);
  const limit = parseOptionalInt(searchParams.get('limit'), DEFAULT_ACCOUNT_FILES_LIMIT, 1, MAX_ACCOUNT_FILES_LIMIT);
  if (limit === null) {
    return withRateLimitHeaders(
      dashboardRefusal(400, undefined, `Invalid "limit" parameter: must be an integer between 1 and ${MAX_ACCOUNT_FILES_LIMIT}.`),
      caller.rateLimit
    );
  }
  const offset = parseOptionalInt(searchParams.get('offset'), 0, 0, MAX_ACCOUNT_FILES_LIMIT);
  if (offset === null) {
    return withRateLimitHeaders(
      dashboardRefusal(400, undefined, `Invalid "offset" parameter: must be an integer between 0 and ${MAX_ACCOUNT_FILES_LIMIT}.`),
      caller.rateLimit
    );
  }

  const { files, hasMore } = await listAccountFilesPage(caller.user.id, Date.now(), { limit, offset });

  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      files,
      limit,
      offset,
      hasMore,
    }),
    caller.rateLimit
  );
}
