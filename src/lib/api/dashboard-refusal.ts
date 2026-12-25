import type { NextRequest, NextResponse } from 'next/server';
import { authErrorHeaders, authResponseHeaders, extractApiKeySecret, validateApiAccess } from '@/lib/api-keys/guard';
import type { ApiKeyScope, QuotaUsage } from '@/lib/api-keys/types';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import type { User } from '@/lib/auth/types';
import type { DashboardRefusalCode } from '@/lib/refusal-codes';
import { codedRefusal, createProblemDetailsResponse, SANDBOX_ROUTE_NOT_ALLOWED_PROBLEM_TYPE } from './problem-details';
import { REGION_MISMATCH_PROBLEM_TYPE } from './region';
import { withRateLimitHeaders } from './rate-limit';

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/** A refusal of a dashboard route, with a code of its closed list where the status cannot say the cause. */
export const dashboardRefusal = codedRefusal<DashboardRefusalCode>;

/** A dashboard route's answer for an id it does not know for the caller, which the status words without a code. */
export const notFoundRefusal = (message: string) => dashboardRefusal(HTTP_NOT_FOUND, undefined, message);

export interface DashboardAccess {
  /** What the caller does, as the English refusals of the route name it ("delete API keys"). */
  action: string;
  /** Whether a key needs the `*` scope, as for changing keys and failed webhooks; a signed-in person always may. */
  adminKey?: boolean;
  /** The scope a key needs to read with this route. */
  scope?: ApiKeyScope;
  /** Deprecated fallback scope (`convert:read` / `convert:write`) honored only for pre-v2 keys (`scopeVersion === undefined`). */
  legacyScopeFallback?: ApiKeyScope;
  /** Whether sandbox (`ff_sandbox_...`) API keys may call this dashboard route (defaults to false). */
  allowSandbox?: boolean;
}

/**
 * The person a dashboard route acts for: the owner of the key the request carries, else the signed-in person, or the
 * refusal. A key is an explicit credential, so it decides over a session cookie sent with it. A refusal of the access check
 * carries its status and `Retry-After` and no code, since the status names its cause; a key without a scope the route
 * needs answers `admin_scope_required`.
 */
export async function resolveDashboardCaller(
  req: NextRequest,
  { action, adminKey = false, scope, legacyScopeFallback, allowSandbox = false }: DashboardAccess
): Promise<{ user: User; rateLimit?: QuotaUsage; responseHeaders?: Record<string, string> } | { refused: NextResponse }> {
  const session = extractApiKeySecret(req) ? { user: null } : await readSessionOrRefusal(req);
  if ('refused' in session) return { refused: session.refused };
  if (session.user) return { user: session.user };

  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: scope,
    legacyScopeFallback,
    allowSandbox,
  });
  if (!auth.authorized || !auth.user) {
    const error = auth.error ?? `Unauthorized: sign in or use a valid API key to ${action}.`;
    if (auth.problemType === SANDBOX_ROUTE_NOT_ALLOWED_PROBLEM_TYPE) {
      return {
        refused: withRateLimitHeaders(
          createProblemDetailsResponse(
            HTTP_FORBIDDEN,
            error,
            req.nextUrl?.pathname || '/api',
            'Forbidden',
            auth.problemType,
            authErrorHeaders(auth),
            undefined,
            { code: auth.code ?? 'sandbox_route_not_allowed' }
          ),
          auth.rateLimit
        ),
      };
    }
    if (auth.problemType === REGION_MISMATCH_PROBLEM_TYPE) {
      return {
        refused: withRateLimitHeaders(
          createProblemDetailsResponse(
            auth.status ?? 422,
            error,
            req.nextUrl?.pathname || '/api',
            'Region Mismatch',
            auth.problemType,
            authErrorHeaders(auth),
            undefined,
            auth.problemExtensions
          ),
          auth.rateLimit
        ),
      };
    }
    return {
      refused: withRateLimitHeaders(
        codedRefusal(auth.status ?? HTTP_UNAUTHORIZED, undefined, error, {}, authErrorHeaders(auth)),
        auth.rateLimit
      ),
    };
  }
  if (adminKey && auth.apiKey && !auth.apiKey.scopes?.includes('*')) {
    return {
      refused: withRateLimitHeaders(
        dashboardRefusal(HTTP_FORBIDDEN, 'admin_scope_required', `Forbidden: API key lacks admin wildcard (*) scope to ${action}.`),
        auth.rateLimit
      ),
    };
  }
  const responseHeaders = authResponseHeaders(auth);
  return {
    user: auth.user,
    rateLimit: auth.rateLimit,
    ...(Object.keys(responseHeaders).length > 0 ? { responseHeaders } : {}),
  };
}
