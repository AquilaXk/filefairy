import type { NextRequest } from 'next/server';
import { readConfigVar } from '../config';
import { signJwt } from './jwt';
import type { UserRecord } from './types';

export const TWO_FACTOR_CHALLENGE_COOKIE_NAME = 'easyconvert_2fa_challenge';
export const TWO_FACTOR_CHALLENGE_TTL_SECONDS = 300;
const TWO_FACTOR_COOKIE_PATH = '/api/auth/2fa';

/** Issues the short-lived JWT that authorizes one `/api/auth/2fa/verify` completion without starting a session. */
export function createTwoFactorChallengeToken(userRecord: Pick<UserRecord, 'id' | 'sessionVersion'>): string {
  return signJwt(
    {
      sub: userRecord.id,
      purpose: 'two_factor',
      sessionVersionAtChallenge: userRecord.sessionVersion ?? 1,
    },
    { expiresInSeconds: TWO_FACTOR_CHALLENGE_TTL_SECONDS }
  );
}

/** Formats an HttpOnly cookie that carries the two-factor challenge across an OAuth callback redirect. */
export function createTwoFactorChallengeCookie(challengeToken: string): string {
  const parts = [
    `${TWO_FACTOR_CHALLENGE_COOKIE_NAME}=${challengeToken}`,
    `Path=${TWO_FACTOR_COOKIE_PATH}`,
    `Max-Age=${TWO_FACTOR_CHALLENGE_TTL_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (readConfigVar('NODE_ENV') === 'production') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/** Formats an expired Set-Cookie header that clears the two-factor challenge cookie. */
export function clearTwoFactorChallengeCookie(): string {
  const parts = [
    `${TWO_FACTOR_CHALLENGE_COOKIE_NAME}=`,
    `Path=${TWO_FACTOR_COOKIE_PATH}`,
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (readConfigVar('NODE_ENV') === 'production') {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/** Reads the two-factor challenge cookie from an incoming request, or returns an empty string when absent. */
export function readTwoFactorChallengeCookie(req: NextRequest): string {
  return req.cookies.get(TWO_FACTOR_CHALLENGE_COOKIE_NAME)?.value ?? '';
}
