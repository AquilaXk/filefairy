'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { planOfCaller, type Plan } from '@/lib/plan-limits';
import { useViewerSessionSeed } from '@/components/ViewerSessionProvider';
import {
  applyServerViewerSession,
  applySessionChange,
  getPaidPlansOnSale,
  getViewerAccount,
  getViewerPlan,
  hasViewerSessionState,
  refreshViewerPlan,
  subscribeViewerPlan,
  viewerAccountOf,
  type SessionUser,
  type ViewerAccount,
  type ViewerSessionSeed,
} from '@/lib/viewer-plan';

const SERVER_PLAN: Plan = 'anonymous';

function seededViewer(seed: ViewerSessionSeed | null): { user: SessionUser | null; plan: Plan; paidPlansOnSale: boolean } {
  if (!seed?.known) return { user: null, plan: SERVER_PLAN, paidPlansOnSale: false };
  return {
    user: seed.user,
    plan: seed.user ? planOfCaller(seed.user) : SERVER_PLAN,
    paidPlansOnSale: seed.paidPlansOnSale,
  };
}

/**
 * Applies the server's session seed before the first client paint, then keeps reading the session for the page mount
 * (unless the page handed a fuller snapshot in `initialUser`). A store that could not answer on the server falls back
 * to the session endpoint here.
 */
export function useViewerSessionSync(initialUser?: SessionUser): void {
  const seed = useViewerSessionSeed();
  const seeded = seed?.known ? seed : null;
  const resolvedInitial = initialUser ?? null;
  useEffect(() => {
    if (resolvedInitial) {
      if (!seeded || !applyServerViewerSession(seeded, resolvedInitial)) {
        applySessionChange(resolvedInitial);
      }
      return;
    }
    if (seeded) {
      applyServerViewerSession(seeded);
      void refreshViewerPlan();
      return;
    }
    void refreshViewerPlan();
  }, [seeded, resolvedInitial]);
}

/** Reads the session when a component that needs the page's plan mounts (the queue, the header's account menu). */
export function useRefreshViewerPlan(initialUser?: SessionUser): void {
  useEffect(() => {
    if (initialUser) {
      applySessionChange(initialUser);
      return;
    }
    void refreshViewerPlan();
  }, [initialUser]);
}

/** The plan of the person using the page: the server's first read, then the session store as it is refreshed. */
export function useViewerPlan(): Plan {
  const seed = useViewerSessionSeed();
  const { plan: serverPlan } = seededViewer(seed);
  return useSyncExternalStore(
    subscribeViewerPlan,
    () => (hasViewerSessionState() || !seed?.known ? getViewerPlan() : serverPlan),
    () => serverPlan
  );
}

/** Whether the server says the paid plans can be bought: the server's first read, then the session store. */
export function usePaidPlansOnSale(): boolean {
  const seed = useViewerSessionSeed();
  const { paidPlansOnSale: serverPaid } = seededViewer(seed);
  return useSyncExternalStore(
    subscribeViewerPlan,
    () => (hasViewerSessionState() || !seed?.known ? getPaidPlansOnSale() : serverPaid),
    () => serverPaid
  );
}

/** The signed-in person of the page, from the same session read as `useViewerPlan`; null for a visitor. */
export function useViewerAccount(initialUser?: SessionUser): ViewerAccount | null {
  const seed = useViewerSessionSeed();
  useViewerSessionSync(initialUser);
  const seededUser = initialUser ?? seededViewer(seed).user;
  return useSyncExternalStore(
    subscribeViewerPlan,
    () => (hasViewerSessionState() || !seededUser ? getViewerAccount() : viewerAccountOf(seededUser)),
    () => (seededUser ? viewerAccountOf(seededUser) : null)
  );
}
