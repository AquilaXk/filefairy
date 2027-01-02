import { NextRequest, NextResponse } from 'next/server';
import {
  clearScopedOAuthStateCookieHeader,
  consumeOAuthSession,
  exchangeGitHubCode,
  getAppOrigin,
  GITHUB_OAUTH_STATE_COOKIE_NAME,
  isGitHubOAuthConfigured,
  isMatchingOAuthState,
} from '@/lib/auth/oauth';
import { isDisposableEmail } from '@/lib/auth/disposable-email';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { handOverUnverifiedAccount, isEligibleForUnverifiedHandover } from '@/lib/auth/standing-access';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { createSessionCookie, createSessionToken, getSessionFromRequest } from '@/lib/auth/session';
import { createTwoFactorChallengeCookie, createTwoFactorChallengeToken } from '@/lib/auth/two-factor-challenge';
import type { GitHubUserInfo, UserRecord } from '@/lib/auth/types';
import { getPathname } from '@/i18n/navigation';
import { routing, type AppLocale } from '@/i18n/routing';
import { TERMS_VERSION, termsRefusal } from '@/lib/legal/documents';
import { formatSafeLogError } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/auth/github/callback');
const GITHUB_COOKIE_PATH = '/api/auth/github';

export const dynamic = 'force-dynamic';

function clearGitHubStateCookie(): string {
  return clearScopedOAuthStateCookieHeader(GITHUB_OAUTH_STATE_COOKIE_NAME, GITHUB_COOKIE_PATH);
}

function redirectTo(origin: string, locale: AppLocale, pathname: string, search = ''): NextResponse {
  const res = NextResponse.redirect(new URL(`${getPathname({ locale, href: pathname })}${search}`, origin));
  res.headers.append('Set-Cookie', clearGitHubStateCookie());
  return res;
}

function redirectToSignUpForTerms(
  origin: string,
  locale: AppLocale,
  refusal: NonNullable<ReturnType<typeof termsRefusal>>
): NextResponse {
  return redirectTo(
    origin,
    locale,
    '/auth',
    `?tab=register&error=${refusal === 'terms_outdated' ? 'terms_outdated' : 'terms_required'}`
  );
}

function isDuplicateUserError(err: unknown): boolean {
  return err instanceof Error && err.message.toLowerCase().includes('already exists');
}

async function resolveByGithubIdRecord(
  req: NextRequest,
  origin: string,
  locale: AppLocale,
  githubProfile: GitHubUserInfo,
  existing: UserRecord
): Promise<{ userRecord: UserRecord } | { response: NextResponse }> {
  if (typeof existing.suspendedAt === 'number') {
    return { response: redirectTo(origin, locale, '/auth', '?error=account_suspended') };
  }
  if (existing.emailVerified === false) {
    const currentSessionUser = await getSessionFromRequest(req);
    if (!currentSessionUser || currentSessionUser.id !== existing.id) {
      return {
        response: redirectTo(
          origin,
          locale,
          '/auth',
          `?error=account_linking_required&email=${encodeURIComponent(githubProfile.email)}`
        ),
      };
    }
    const emailMatches = existing.email.trim().toLowerCase() === githubProfile.email.trim().toLowerCase();
    const updates: Parameters<typeof redisUserStore.updateUser>[1] = {};
    if (emailMatches) {
      updates.emailVerified = true;
    }
    if (githubProfile.avatarUrl && !existing.avatarUrl) {
      updates.avatarUrl = githubProfile.avatarUrl;
    }
    if (Object.keys(updates).length > 0) {
      const confirmed = await redisUserStore.updateUser(existing.id, updates);
      return { userRecord: confirmed || existing };
    }
    return { userRecord: existing };
  }
  if (githubProfile.avatarUrl && !existing.avatarUrl) {
    const updated = await redisUserStore.updateUser(existing.id, { avatarUrl: githubProfile.avatarUrl });
    return { userRecord: updated || existing };
  }
  return { userRecord: existing };
}

async function resolveByEmailRecord(
  req: NextRequest,
  origin: string,
  locale: AppLocale,
  oauthSession: { acceptedTermsVersion?: string },
  githubProfile: GitHubUserInfo,
  existing: UserRecord
): Promise<{ userRecord: UserRecord; auditEvent: string } | { response: NextResponse }> {
  if (typeof existing.suspendedAt === 'number') {
    return { response: redirectTo(origin, locale, '/auth', '?error=account_suspended') };
  }
  if (existing.githubId && existing.githubId !== githubProfile.id) {
    return {
      response: redirectTo(
        origin,
        locale,
        '/auth',
        `?error=account_linking_required&email=${encodeURIComponent(githubProfile.email)}`
      ),
    };
  }
  if (existing.githubId === githubProfile.id) {
    const resolved = await resolveByGithubIdRecord(req, origin, locale, githubProfile, existing);
    return 'response' in resolved ? resolved : { userRecord: resolved.userRecord, auditEvent: 'oauth.github.signin' };
  }
  if (isEligibleForUnverifiedHandover(existing)) {
    if (isDisposableEmail(githubProfile.email)) {
      return { response: redirectTo(origin, locale, '/auth', '?error=disposable_email') };
    }
    const termsRefused = termsRefusal(oauthSession.acceptedTermsVersion);
    if (termsRefused) return { response: redirectToSignUpForTerms(origin, locale, termsRefused) };
    const takenOver = await handOverUnverifiedAccount(existing.id, {
      provider: 'github',
      githubId: githubProfile.id,
      avatarUrl: githubProfile.avatarUrl || existing.avatarUrl,
      acceptedTermsVersion: TERMS_VERSION,
    });
    return { userRecord: takenOver, auditEvent: 'oauth.github.handover' };
  }
  const currentSessionUser = await getSessionFromRequest(req);
  if (currentSessionUser && currentSessionUser.id === existing.id) {
    const linked = await redisUserStore.linkGithubId(existing.id, githubProfile.id, {
      avatarUrl: githubProfile.avatarUrl || existing.avatarUrl,
      emailVerified: true,
    });
    if (linked !== 'ok') {
      return {
        response: redirectTo(
          origin,
          locale,
          '/auth',
          `?error=account_linking_required&email=${encodeURIComponent(githubProfile.email)}`
        ),
      };
    }
    const refreshed = await redisUserStore.findById(existing.id);
    return { userRecord: refreshed || existing, auditEvent: 'oauth.github.linked' };
  }
  return {
    response: redirectTo(
      origin,
      locale,
      '/auth',
      `?error=account_linking_required&email=${encodeURIComponent(githubProfile.email)}`
    ),
  };
}

async function resolveOrCreateGitHubUser(
  req: NextRequest,
  origin: string,
  locale: AppLocale,
  oauthSession: { acceptedTermsVersion?: string },
  githubProfile: GitHubUserInfo
): Promise<{ userRecord: UserRecord; auditEvent: string } | { response: NextResponse }> {
  const byGithubId = await redisUserStore.findByGithubId(githubProfile.id);
  if (byGithubId) {
    const resolved = await resolveByGithubIdRecord(req, origin, locale, githubProfile, byGithubId);
    return 'response' in resolved ? resolved : { userRecord: resolved.userRecord, auditEvent: 'oauth.github.signin' };
  }

  const byEmail = await redisUserStore.findByEmail(githubProfile.email);
  if (byEmail) {
    return resolveByEmailRecord(req, origin, locale, oauthSession, githubProfile, byEmail);
  }

  if (isDisposableEmail(githubProfile.email)) {
    return { response: redirectTo(origin, locale, '/auth', '?error=disposable_email') };
  }
  const termsRefused = termsRefusal(oauthSession.acceptedTermsVersion);
  if (termsRefused) return { response: redirectToSignUpForTerms(origin, locale, termsRefused) };

  try {
    const created = await redisUserStore.createUser({
      email: githubProfile.email,
      name: githubProfile.name,
      avatarUrl: githubProfile.avatarUrl,
      tier: 'free',
      provider: 'github',
      githubId: githubProfile.id,
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    return { userRecord: created, auditEvent: 'oauth.github.signup' };
  } catch (createErr) {
    if (!isDuplicateUserError(createErr)) throw createErr;
    const racedByGithub = await redisUserStore.findByGithubId(githubProfile.id);
    if (racedByGithub) {
      const resolved = await resolveByGithubIdRecord(req, origin, locale, githubProfile, racedByGithub);
      return 'response' in resolved ? resolved : { userRecord: resolved.userRecord, auditEvent: 'oauth.github.signin' };
    }
    const racedByEmail = await redisUserStore.findByEmail(githubProfile.email);
    if (!racedByEmail) throw createErr;
    return resolveByEmailRecord(req, origin, locale, oauthSession, githubProfile, racedByEmail);
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const oauthError = searchParams.get('error');
  const code = searchParams.get('code');
  const state = searchParams.get('state');

  const origin = getAppOrigin();
  const redirectUri = `${origin}/api/auth/github/callback`;

  if (!isGitHubOAuthConfigured()) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=oauth_unavailable');
  }

  if (oauthError) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=oauth_denied');
  }

  const stateCookie = req.cookies.get(GITHUB_OAUTH_STATE_COOKIE_NAME)?.value;
  if (!isMatchingOAuthState(stateCookie, state) || !state) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=invalid_oauth_state');
  }

  let oauthSession;
  try {
    oauthSession = await consumeOAuthSession(state);
  } catch (error) {
    if (error instanceof AuthStoreUnavailableError) {
      return redirectTo(origin, routing.defaultLocale, '/auth', '?error=oauth_exchange_failed');
    }
    throw error;
  }

  if (!oauthSession || oauthSession.provider !== 'github') {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=invalid_oauth_state');
  }
  const { locale } = oauthSession;

  if (!code) {
    return redirectTo(origin, locale, '/auth', '?error=oauth_code_missing');
  }

  try {
    const githubProfile = await exchangeGitHubCode(code, redirectUri, oauthSession.codeVerifier);
    const resolved = await resolveOrCreateGitHubUser(req, origin, locale, oauthSession, githubProfile);
    if ('response' in resolved) return resolved.response;

    const { userRecord, auditEvent } = resolved;

    if (userRecord.twoFactorEnabled && userRecord.twoFactorSecret) {
      const challengeToken = createTwoFactorChallengeToken(userRecord);
      const challengeRedirect = redirectTo(origin, locale, '/auth', '?twoFactor=1');
      challengeRedirect.headers.append('Set-Cookie', createTwoFactorChallengeCookie(challengeToken));
      log.info('auth_audit', { event: `${auditEvent}.2fa_challenge`, userId: userRecord.id });
      return challengeRedirect;
    }

    const user = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(userRecord));
    const token = createSessionToken(user);
    const redirectResponse = redirectTo(origin, locale, '/dashboard');
    redirectResponse.headers.append('Set-Cookie', createSessionCookie(token));
    log.info('auth_audit', { event: auditEvent, userId: userRecord.id });
    return redirectResponse;
  } catch (err: unknown) {
    log.warn('[oauth/github] Callback exchange failed', { error: formatSafeLogError(err) });
    return redirectTo(origin, locale, '/auth', '?error=oauth_exchange_failed');
  }
}
