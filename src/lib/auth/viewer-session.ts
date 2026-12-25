import type { ViewerSessionSeed } from '@/lib/viewer-plan';
import { sessionTokenFromCookieHeader } from './session-cookie';
import { createLogger } from '../logger';

const log = createLogger('auth/viewer-session');

/**
 * The viewer of a page request, read on the server from the request's Cookie header so the first paint carries the right
 * account and plan. Without a session cookie the viewer is a visitor and no store is asked. A store that cannot answer
 * yields `known: false`, so the browser reads the session itself as it did before instead of treating the person as signed out.
 * Whether paid plans are on sale is answered by the session request the page makes when it mounts.
 */
export async function readViewerSessionFromCookieHeader(
  cookieHeader: string | null | undefined
): Promise<ViewerSessionSeed> {
  const token = sessionTokenFromCookieHeader(cookieHeader);
  if (!token) return { user: null, paidPlansOnSale: false, known: true };
  try {
    const { getSessionFromToken } = await import('./session');
    const user = await getSessionFromToken(token);
    return {
      user: user ? { id: user.id, name: user.name, tier: user.tier } : null,
      paidPlansOnSale: false,
      known: true,
    };
  } catch (error) {
    log.error('[layout] Reading the session on the server failed', { error: error });
    return { user: null, paidPlansOnSale: false, known: false };
  }
}
