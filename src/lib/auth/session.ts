import { DEFAULT_JWT_AUDIENCE, DEFAULT_JWT_ISSUER, signJwt, verifyJwt } from './jwt';
import { readConfigVar } from '../config';
import { redisKeyStore } from '../api-keys/redis-key-store';
import { redisUserStore } from './redis-user-store';
import type { SessionPayload, User } from './types';
import {
  HOST_SESSION_COOKIE_NAME,
  LEGACY_SESSION_COOKIE_NAME,
  sessionCookieName,
  sessionTokenFromCookieHeader,
} from './session-cookie';

/** The plain name of the session cookie (development, tests and sessions issued before the `__Host-` prefix); `sessionCookieName()` is the one written. */
export const SESSION_COOKIE_NAME = LEGACY_SESSION_COOKIE_NAME;
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days

/**
 * Creates an RFC 7519 JWT session token for an authenticated user.
 */
export function createSessionToken(
  user: User,
  options?: { jti?: string; expiresInSeconds?: number }
): string {
  const payload: Omit<SessionPayload, 'iat' | 'exp'> = {
    sub: user.id,
    email: user.email,
    name: user.name,
    tier: user.tier,
    sessionVersion: user.sessionVersion ?? 1,
  };
  return signJwt(payload, {
    jti: options?.jti,
    expiresInSeconds: options?.expiresInSeconds ?? SESSION_MAX_AGE_SECONDS,
    sessionVersion: user.sessionVersion ?? 1,
  });
}

/**
 * Revokes a specific session by its JTI (JWT ID).
 */
export async function revokeSession(jti: string, remainingSeconds?: number): Promise<void> {
  const ttl = remainingSeconds ?? SESSION_MAX_AGE_SECONDS;
  await redisUserStore.revokeJti(jti, ttl);
}

/**
 * Checks whether a session JTI is revoked.
 */
export async function isSessionRevoked(jti: string): Promise<boolean> {
  return redisUserStore.isJtiRevoked(jti);
}

/**
 * Revokes all active sessions for a user by incrementing their sessionVersion.
 */
export async function revokeAllUserSessions(userId: string): Promise<number> {
  return redisUserStore.incrementSessionVersion(userId);
}

/**
 * Formats a Set-Cookie header string for the session token.
 */
export function createSessionCookie(token: string): string {
  const isProd = readConfigVar('NODE_ENV') === 'production';
  const cookieParts = [
    `${sessionCookieName()}=${token}`,
    'Path=/',
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
  ];

  if (isProd) {
    cookieParts.push('Secure');
  }

  return cookieParts.join('; ');
}

function expiredCookie(name: string): string {
  const cookieParts = [`${name}=`, 'Path=/', 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'];
  if (readConfigVar('NODE_ENV') === 'production') {
    cookieParts.push('Secure');
  }
  return cookieParts.join('; ');
}

/**
 * Formats a Set-Cookie header string to invalidate/clear the session cookie under the name it is written with.
 */
export function clearSessionCookie(): string {
  return expiredCookie(sessionCookieName());
}

/**
 * The Set-Cookie headers that clear the session cookie under every name a request may carry it (a session issued before the
 * `__Host-` prefix has the plain name), so a sign-out leaves no session behind.
 */
export function clearSessionCookies(): string[] {
  return [HOST_SESSION_COOKIE_NAME, LEGACY_SESSION_COOKIE_NAME]
    .filter((name) => name === sessionCookieName() || name === LEGACY_SESSION_COOKIE_NAME)
    .map(expiredCookie);
}

/**
 * Extracts and verifies the authenticated user from an incoming Request.
 * Supports HttpOnly session cookie and Authorization: Bearer <jwt> header.
 */
export async function getSessionFromRequest(request: Request): Promise<User | null> {
  if (!request?.headers || typeof request.headers.get !== 'function') {
    return null;
  }
  // 1. Check Cookie header (the `__Host-` name first, then the plain name of earlier sessions)
  let token = sessionTokenFromCookieHeader(request.headers.get('cookie'));

  // 2. Check Authorization header (RFC 9110 §11.1 case-insensitive scheme)
  if (!token) {
    const authHeader = request.headers.get('authorization');
    const bearerMatch = authHeader ? /^bearer\s+(.+)$/i.exec(authHeader.trim()) : null;
    if (bearerMatch) {
      token = bearerMatch[1].trim();
    }
  }

  if (!token) {
    return null;
  }

  return getSessionFromToken(token);
}

/**
 * The signed-in user a session token stands for, or null when the token is invalid, expired, revoked, older than the
 * account's session version (or carries none), or the account is gone. A request's cookie and a server-rendered page's cookie
 * both end here.
 *
 * @throws AuthStoreUnavailableError when the session store cannot answer: a session is never accepted without its check.
 */
export async function getSessionFromToken(token: string): Promise<User | null> {
  const payload = verifyJwt<SessionPayload>(token, {
    issuer: DEFAULT_JWT_ISSUER,
    audience: DEFAULT_JWT_AUDIENCE,
  });
  if (!payload?.sub || payload.purpose !== undefined) {
    return null;
  }

  // Read JTI revocation, account record, and live session version in one Redis MGET round-trip.
  const { revoked, user: userRecord, sessionVersion: liveSessionVersion } = await redisUserStore.readSessionContext(
    payload.sub,
    payload.jti
  );
  if (revoked || !userRecord || typeof userRecord.suspendedAt === 'number') {
    return null;
  }

  // A token older than the account's session version is a revoked session. A token without the claim is older than any
  // version (every token this server issues carries it), so it is refused instead of skipping the check.
  const currentVersion = Math.max(userRecord.sessionVersion ?? 1, liveSessionVersion);
  if ((payload.sessionVersion ?? 0) < currentVersion) {
    return null;
  }

  // An account with package credits has the paid tier whatever its record says: the balance is held beside the account.
  return redisKeyStore.withCreditTier(redisUserStore.sanitizeUser(userRecord));
}

