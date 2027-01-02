import { NextRequest, NextResponse } from 'next/server';
import { resolveDashboardCaller } from '@/lib/api/dashboard-refusal';
import { withRateLimitHeaders } from '@/lib/api/rate-limit';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { unlimitedQuotaUsage } from '@/lib/api-keys/quota-window';
import { isPricingEnabled } from '@/lib/billing/config';
import { authStoreUnavailableRefusal } from '@/lib/api/problem-details';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const caller = await resolveDashboardCaller(req, { action: 'read the usage', allowSandbox: true });
  if ('refused' in caller) return caller.refused;

  if (!isPricingEnabled()) {
    return withRateLimitHeaders(
      NextResponse.json({
        success: true,
        usage: unlimitedQuotaUsage(),
        charges: [],
      }),
      caller.rateLimit
    );
  }

  let usage;
  let charges;
  try {
    [usage, charges] = await Promise.all([redisKeyStore.getQuotaUsage(caller.user.id), redisKeyStore.recentCharges(caller.user.id)]);
  } catch (error) {
    if (error instanceof AuthStoreUnavailableError) return withRateLimitHeaders(authStoreUnavailableRefusal(error), caller.rateLimit);
    throw error;
  }
  return withRateLimitHeaders(
    NextResponse.json({
      success: true,
      usage,
      charges,
    }),
    caller.rateLimit
  );
}
