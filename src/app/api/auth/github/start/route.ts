import { NextRequest, NextResponse } from 'next/server';
import {
  buildOAuthStateCookieHeader,
  createOAuthSession,
  getAppOrigin,
  getGitHubOAuthUrl,
  GITHUB_OAUTH_STATE_COOKIE_NAME,
  isGitHubOAuthConfigured,
  offeredLocale,
} from '@/lib/auth/oauth';
import { authStoreUnavailableRefusal, codedRefusal } from '@/lib/api/problem-details';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import type { AuthErrorCode } from '@/lib/refusal-codes';
import { TERMS_VERSION, termsRefusal, termsRefusalText } from '@/lib/legal/documents';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/auth/github/start');
const GITHUB_COOKIE_PATH = '/api/auth/github';

export const dynamic = 'force-dynamic';

function wantsJsonResponse(req: NextRequest): boolean {
  if (req.nextUrl.searchParams.get('format') === 'json') return true;
  const accept = req.headers.get('accept') ?? '';
  return accept.includes('application/json') && !accept.includes('text/html');
}

export async function GET(req: NextRequest) {
  if (!isGitHubOAuthConfigured()) {
    return codedRefusal<AuthErrorCode>(503, 'oauth_unavailable', 'GitHub sign-in is not configured on this server.');
  }

  const origin = getAppOrigin();
  const redirectUri = `${origin}/api/auth/github/callback`;

  try {
    const { searchParams } = req.nextUrl;
    const sentVersion = searchParams.get('acceptedTermsVersion');
    if (sentVersion !== null && termsRefusal(sentVersion) === 'terms_outdated') {
      return codedRefusal<AuthErrorCode>(400, 'terms_outdated', termsRefusalText('terms_outdated'));
    }

    const session = await createOAuthSession({
      provider: 'github',
      locale: offeredLocale(searchParams.get('locale')),
      acceptedTermsVersion: sentVersion === TERMS_VERSION ? sentVersion : undefined,
    });
    const url = getGitHubOAuthUrl(redirectUri, session);

    const res = wantsJsonResponse(req)
      ? NextResponse.json({ success: true, url })
      : NextResponse.redirect(url);

    res.headers.set('Set-Cookie', buildOAuthStateCookieHeader(GITHUB_OAUTH_STATE_COOKIE_NAME, session.state, GITHUB_COOKIE_PATH));
    return res;
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    log.error('[oauth/github] The authorization URL could not be made:', { error: formatSafeLogError(err) });
    return NextResponse.json({ success: false, error: 'The authorization URL could not be made.' }, { status: 500 });
  }
}
