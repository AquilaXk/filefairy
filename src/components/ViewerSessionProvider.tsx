'use client';

import React, { createContext, useContext } from 'react';
import type { ViewerSessionSeed } from '@/lib/viewer-plan';

const ViewerSessionContext = createContext<ViewerSessionSeed | null>(null);

/** Hands the account and plan the server read for this request to the client components that draw them. */
export function ViewerSessionProvider({
  seed,
  children,
}: Readonly<{ seed: ViewerSessionSeed; children: React.ReactNode }>) {
  return <ViewerSessionContext.Provider value={seed}>{children}</ViewerSessionContext.Provider>;
}

export function useViewerSessionSeed(): ViewerSessionSeed | null {
  return useContext(ViewerSessionContext);
}
