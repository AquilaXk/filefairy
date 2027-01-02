import { NextRequest, NextResponse } from 'next/server';
import {
  exchangeGoogleCode,
  consumeOAuthSession,
  getAppOrigin,
  OAUTH_STATE_COOKIE_NAME,
} from '@/lib/auth/oauth';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { handOverUnverifiedAccount, isEligibleForUnverifiedHandover } from '@/lib/auth/standing-access';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import { createSessionToken, createSessionCookie, getSessionFromRequest } from '@/lib/auth/session';
import { createTwoFactorChallengeCookie, createTwoFactorChallengeToken } from '@/lib/auth/two-factor-challenge';
import { getPathname } from '@/i18n/navigation';
import { routing, type AppLocale } from '@/i18n/routing';
import { readConfigVar } from '@/lib/config';
import { TERMS_VERSION, termsRefusal } from '@/lib/legal/documents';

export const dynamic = 'force-dynamic';

/** A redirect to `pathname` in `locale` (its prefix, none for the default language), with `search` as it is. */
function redirectTo(origin: string, locale: AppLocale, pathname: string, search = ''): NextResponse {
  return NextResponse.redirect(new URL(`${getPathname({ locale, href: pathname })}${search}`, origin));
}

/** The answer for a Google sign-in that did not accept the terms in force: back to the sign-up tab, which asks for them. */
function redirectToSignUpForTerms(origin: string, locale: AppLocale, refusal: NonNullable<ReturnType<typeof termsRefusal>>): NextResponse {
  return redirectTo(origin, locale, '/auth', `?tab=register&error=${refusal === 'terms_outdated' ? 'terms_outdated' : 'terms_required'}`);
}

function clearOAuthStateCookieHeader(): string {
  const isProd = readConfigVar('NODE_ENV') === 'production';
  return `${OAUTH_STATE_COOKIE_NAME}=; Path=/api/auth/google; Max-Age=0; HttpOnly; SameSite=Lax; ${isProd ? 'Secure;' : ''}`;
}

function isDuplicateUserError(err: unknown): boolean {
  return err instanceof Error && err.message.toLowerCase().includes('already exists');
}

async function resolveExistingGoogleUser(
  req: NextRequest,
  origin: string,
  locale: AppLocale,
  oauthSession: { acceptedTermsVersion?: string },
  googleProfile: { email: string; picture?: string },
  existing: NonNullable<Awaited<ReturnType<typeof redisUserStore.findByEmail>>>
): Promise<{ userRecord: NonNullable<Awaited<ReturnType<typeof redisUserStore.findByEmail>>> } | { response: NextResponse }> {
  if (typeof existing.suspendedAt === 'number') {
    const refusedRedirect = redirectTo(origin, locale, '/auth', '?error=account_suspended');
    refusedRedirect.headers.append('Set-Cookie', clearOAuthStateCookieHeader());
    return { response: refusedRedirect };
  }
  if (existing.provider === 'google') {
    if (existing.emailVerified === false) {
      const currentSessionUser = await getSessionFromRequest(req);
      if (!currentSessionUser || currentSessionUser.id !== existing.id) {
        return {
          response: redirectTo(
            origin,
            locale,
            '/auth',
            `?error=account_linking_required&email=${encodeURIComponent(googleProfile.email)}`
          ),
        };
      }
      const confirmed = await redisUserStore.updateUser(existing.id, {
        emailVerified: true,
        ...(googleProfile.picture && !existing.avatarUrl ? { avatarUrl: googleProfile.picture } : {}),
      });
      return { userRecord: confirmed || existing };
    }
    if (googleProfile.picture && !existing.avatarUrl) {
      const updated = await redisUserStore.updateUser(existing.id, { avatarUrl: googleProfile.picture });
      return { userRecord: updated || existing };
    }
    return { userRecord: existing };
  }
  if (isEligibleForUnverifiedHandover(existing)) {
    const termsRefused = termsRefusal(oauthSession.acceptedTermsVersion);
    if (termsRefused) return { response: redirectToSignUpForTerms(origin, locale, termsRefused) };
    const takenOver = await handOverUnverifiedAccount(existing.id, {
      avatarUrl: googleProfile.picture || existing.avatarUrl,
      acceptedTermsVersion: TERMS_VERSION,
    });
    return { userRecord: takenOver };
  }
  const currentSessionUser = await getSessionFromRequest(req);
  if (currentSessionUser && currentSessionUser.id === existing.id) {
    const linked = await redisUserStore.updateUser(existing.id, {
      avatarUrl: googleProfile.picture || existing.avatarUrl,
      provider: 'google',
      emailVerified: true,
    });
    return { userRecord: linked || existing };
  }
  return {
    response: redirectTo(
      origin,
      locale,
      '/auth',
      `?error=account_linking_required&email=${encodeURIComponent(googleProfile.email)}`
    ),
  };
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const oauthError = searchParams.get('error');
  const code = searchParams.get('code');
  const state = searchParams.get('state');

  const origin = getAppOrigin();
  const redirectUri = `${origin}/api/auth/google/callback`;

  if (oauthError) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=oauth_denied');
  }

  // Until the state is consumed the language of the sign-in is unknown, so these answers use the default language.
  // 1. Validate state parameter exists
  if (!state) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=invalid_oauth_state');
  }

  const stateCookie = req.cookies.get(OAUTH_STATE_COOKIE_NAME)?.value;
  if (!stateCookie || stateCookie !== state) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=invalid_oauth_state');
  }

  // 3. Atomically consume OAuth state from Redis or local cache
  let oauthSession;
  try {
    oauthSession = await consumeOAuthSession(state);
  } catch (error) {
    // The store that holds the state is down: the sign-in is not completed, and the page says so as it does for any exchange failure.
    if (error instanceof AuthStoreUnavailableError) return redirectTo(origin, routing.defaultLocale, '/auth', '?error=oauth_exchange_failed');
    throw error;
  }
  if (!oauthSession || (oauthSession.provider && oauthSession.provider !== 'google')) {
    return redirectTo(origin, routing.defaultLocale, '/auth', '?error=invalid_oauth_state');
  }
  const { locale } = oauthSession;

  if (!code) {
    return redirectTo(origin, locale, '/auth', '?error=oauth_code_missing');
  }

  try {
    const googleProfile = await exchangeGoogleCode(code, redirectUri, oauthSession.codeVerifier, oauthSession.nonce);
    let userRecord = await redisUserStore.findByEmail(googleProfile.email);

    if (!userRecord) {
      const termsRefused = termsRefusal(oauthSession.acceptedTermsVersion);
      if (termsRefused) return redirectToSignUpForTerms(origin, locale, termsRefused);
      try {
        userRecord = await redisUserStore.createUser({
          email: googleProfile.email,
          name: googleProfile.name,
          avatarUrl: googleProfile.picture,
          tier: 'free',
          provider: 'google',
          emailVerified: true,
          acceptedTermsVersion: TERMS_VERSION,
        });
      } catch (createErr) {
        if (!isDuplicateUserError(createErr)) throw createErr;
        const raced = await redisUserStore.findByEmail(googleProfile.email);
        if (!raced) throw createErr;
        const resolved = await resolveExistingGoogleUser(req, origin, locale, oauthSession, googleProfile, raced);
        if ('response' in resolved) return resolved.response;
        userRecord = resolved.userRecord;
      }
    } else {
      const resolved = await resolveExistingGoogleUser(req, origin, locale, oauthSession, googleProfile, userRecord);
      if ('response' in resolved) return resolved.response;
      userRecord = resolved.userRecord;
    }

    // Accounts with 2FA enabled must complete the TOTP challenge before receiving a session cookie.
    if (userRecord.twoFactorEnabled && userRecord.twoFactorSecret) {
      const challengeToken = createTwoFactorChallengeToken(userRecord);
      const challengeRedirect = redirectTo(origin, locale, '/auth', '?twoFactor=1');
      challengeRedirect.headers.append('Set-Cookie', createTwoFactorChallengeCookie(challengeToken));
      challengeRedirect.headers.append('Set-Cookie', clearOAuthStateCookieHeader());
      return challengeRedirect;
    }

    const user = await redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(userRecord));
    const token = createSessionToken(user);
    const sessionCookieHeader = createSessionCookie(token);

    const redirectResponse = redirectTo(origin, locale, '/dashboard');
    redirectResponse.headers.append('Set-Cookie', sessionCookieHeader);
    redirectResponse.headers.append('Set-Cookie', clearOAuthStateCookieHeader());

    return redirectResponse;
  } catch {
    return redirectTo(origin, locale, '/auth', '?error=oauth_exchange_failed');
  }
}

