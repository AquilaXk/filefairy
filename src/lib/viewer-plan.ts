import { maxFileBytes, planOfCaller, type Plan } from './plan-limits';

const SESSION_ENDPOINT = '/api/auth/me';

/** The signed-in person the header names: the name and tier the session endpoint answered with. */
export interface ViewerAccount {
  name: string;
  tier: string;
}

let viewerPlan: Plan = 'anonymous';
/** Whether the paid plans can be bought on this server, as the session endpoint says; false until it answers. */
let paidPlansOnSale = false;
let viewerAccount: ViewerAccount | null = null;
let sessionKnown = false;
let seededAccount: ViewerAccount | null = null;
/** The newest read of the session that has not ended, which overlapping callers share. */
let reading: Promise<void> | undefined;
let latestRead = 0;
let appliedServerSeedKey: string | null = null;
const listeners = new Set<() => void>();

export function getViewerPlan(): Plan {
  return viewerPlan;
}

export function getPaidPlansOnSale(): boolean {
  return paidPlansOnSale;
}

function setPaidPlansOnSale(next: boolean): void {
  if (next === paidPlansOnSale) return;
  paidPlansOnSale = next;
  for (const listener of listeners) listener();
}

/** Whether the session store has been populated by `/api/auth/me` or `applySessionChange`. */
export function hasViewerSessionState(): boolean {
  return sessionKnown;
}

function sameAccount(a: ViewerAccount | null, b: ViewerAccount | null): boolean {
  return a === b || (a !== null && b !== null && a.name === b.name && a.tier === b.tier);
}

function setViewer(plan: Plan, account: ViewerAccount | null, markKnown = true): void {
  const changed = (markKnown && !sessionKnown) || plan !== viewerPlan || !sameAccount(account, viewerAccount);
  if (markKnown) sessionKnown = true;
  if (!changed) return;
  viewerPlan = plan;
  viewerAccount = account;
  for (const listener of listeners) listener();
}

export function setViewerPlan(next: Plan): void {
  if (next === 'anonymous') {
    sessionKnown = false;
    setViewer('anonymous', null, false);
    return;
  }
  setViewer(next, viewerAccount);
}

/** The signed-in person, or null for a visitor without a session (and until the session endpoint answers). */
export function getViewerAccount(): ViewerAccount | null {
  return viewerAccount;
}

export function subscribeViewerPlan(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The most bytes one file may have for the viewer's plan: anonymous until the session answers. */
export function getViewerMaxFileBytes(): number {
  return maxFileBytes(viewerPlan);
}

/** The longest the page waits for the session endpoint; a read that takes longer ends and the viewer keeps what it had. */
const SESSION_READ_TIMEOUT_MS = 5000;
const HTTP_UNAUTHORIZED = 401;

interface Viewer {
  plan: Plan;
  account: ViewerAccount | null;
  /** What the session endpoint said of the paid plans; absent when the answer did not say. */
  paidPlansOnSale?: boolean;
}

const SIGNED_OUT: Viewer = { plan: 'anonymous', account: null };

/** The part of a user record that names the viewer; the session endpoint and the sign-in answers carry it. */
export interface SessionUser {
  id?: string;
  name?: string;
  tier?: string;
}

/** What the server read for the page request, applied by the first client paint before any session request answers. */
export interface ViewerSessionSeed {
  readonly user: SessionUser | null;
  readonly paidPlansOnSale: boolean;
  /** False when the server could not check the session, so the browser reads it itself. */
  readonly known: boolean;
}

/** Stable `ViewerAccount` projection of `user` for SSR and client hydration snapshots. */
export function viewerAccountOf(user: SessionUser): ViewerAccount {
  const name = user.name ?? '';
  const tier = user.tier ?? '';
  if (viewerAccount && viewerAccount.name === name && viewerAccount.tier === tier) {
    return viewerAccount;
  }
  if (!seededAccount || seededAccount.name !== name || seededAccount.tier !== tier) {
    seededAccount = { name, tier };
  }
  return seededAccount;
}

function viewerOf(user: SessionUser): Viewer {
  return { plan: planOfCaller(user), account: viewerAccountOf(user) };
}

/**
 * Who the session endpoint says the viewer is: nobody on a 401 or an answer without a user. Undefined when it does not
 * say, as for a 429 or a server error: that answers nothing about the session, so the viewer keeps what it had.
 */
async function askSession(): Promise<Viewer | undefined> {
  const res = await fetch(SESSION_ENDPOINT, { signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS) });
  if (res.status === HTTP_UNAUTHORIZED) return SIGNED_OUT;
  if (!res.ok) return undefined;
  const body = (await res.json()) as { success?: boolean; user?: SessionUser; paidPlansOnSale?: boolean };
  return { ...(body.success && body.user ? viewerOf(body.user) : SIGNED_OUT), paidPlansOnSale: body.paidPlansOnSale === true };
}

/**
 * Asks the session endpoint who the viewer is and what plan the session has. Callers that overlap share one request; a
 * request that ended is not kept, so the next caller asks again, as a component that mounts on a new page does. A
 * network failure, a timeout or an answer that says nothing about the session keeps the plan the viewer already had,
 * which starts as the anonymous one, the smallest limit.
 */
export function refreshViewerPlan(): Promise<void> {
  if (reading) return reading;
  const readId = ++latestRead;
  const read: Promise<void> = askSession()
    .then(
      (viewer) => {
        if (!viewer || readId !== latestRead) return;
        setViewer(viewer.plan, viewer.account);
        if (viewer.paidPlansOnSale !== undefined) setPaidPlansOnSale(viewer.paidPlansOnSale);
      },
      () => undefined
    )
    .finally(() => {
      if (readId === latestRead) reading = undefined;
    });
  reading = read;
  return read;
}

/**
 * Sets the viewer from a session change the page itself made: the user a sign-in or a registration answered with, or
 * null once a sign-out was answered ok. That answer is the session, so no second read is needed; a read that began
 * before the change is dropped when it ends, and the next read starts anew. A sign-out that failed changes nothing:
 * the session, and so the account, still exists, and the page keeps showing it.
 */
export function applySessionChange(user: SessionUser | null): void {
  latestRead++;
  reading = undefined;
  const viewer = user ? viewerOf(user) : SIGNED_OUT;
  setViewer(viewer.plan, viewer.account);
}

function seedKeyOf(seed: ViewerSessionSeed): string {
  const user = seed.user;
  return `${seed.known}|${seed.paidPlansOnSale}|${user?.id ?? ''}|${user?.name ?? ''}|${user?.tier ?? ''}`;
}

/**
 * Applies the server's read of the session once per seed, so the first paint has the account and plan before the
 * browser asks the session endpoint. A later page mount does not reapply an older seed over a sign-in or sign-out
 * the page itself made. `user` defaults to the seed's account and lets a page with a fuller snapshot name the person.
 */
export function applyServerViewerSession(
  seed: ViewerSessionSeed,
  user: SessionUser | null = seed.user
): boolean {
  const key = seedKeyOf(seed);
  if (appliedServerSeedKey === key) return false;
  appliedServerSeedKey = key;
  latestRead++;
  reading = undefined;
  setPaidPlansOnSale(seed.paidPlansOnSale);
  const viewer = user ? viewerOf(user) : SIGNED_OUT;
  setViewer(viewer.plan, viewer.account);
  return true;
}
