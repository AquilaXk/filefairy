import { NextRequest, NextResponse } from 'next/server';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { anonymousUserId } from '@/lib/auth/anonymous-identity';
import { resolveAuthClientIp } from '@/lib/auth/login-rate-limiter';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { isBillingConfigured, isPricingEnabled } from '@/lib/billing/config';
import { isLikelyBrowserUserAgent, recordBrowserVisit } from '@/lib/metrics/daily-activity';
import { isFromOwnPage } from '@/lib/security/own-page';

export const dynamic = 'force-dynamic';

function trackBrowserVisitBestEffort(req: NextRequest, userId: string | undefined): void {
  try {
    if (!isFromOwnPage(req) || !isLikelyBrowserUserAgent(req.headers.get('user-agent'))) return;
    let actorId = userId;
    if (!actorId) {
      const resolved = resolveAuthClientIp(req);
      if (!('clientIp' in resolved) || !resolved.clientIp) return;
      actorId = anonymousUserId(resolved.clientIp);
    }
    void recordBrowserVisit({
      actorId,
      client: redisKeyStore.getRedisClient(),
      keyPrefix: redisKeyStore.getPrefix(),
    }).catch(() => {});
  } catch {
    // Telemetry errors must never affect the session endpoint.
  }
}

export async function GET(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  const { user } = session;
  // The page words a file over its plan's limit with the next plan that can be bought, and it is prerendered, so the server says here.
  const pricingEnabled = isPricingEnabled();
  const paidPlansOnSale = isBillingConfigured();
  const unlimitedQuota = !pricingEnabled;
  trackBrowserVisitBestEffort(req, user?.id);

  const NO_STORE = { 'Cache-Control': 'private, no-store' };
  if (!user) {
    // A visitor without a session is an expected state, not an error: answering 200 keeps the browser console clean.
    return NextResponse.json(
      { success: false, authenticated: false, user: null, paidPlansOnSale, pricingEnabled, unlimitedQuota },
      { headers: NO_STORE }
    );
  }

  return NextResponse.json(
    {
      success: true,
      authenticated: true,
      user,
      paidPlansOnSale,
      pricingEnabled,
      unlimitedQuota,
    },
    { headers: NO_STORE }
  );
}
