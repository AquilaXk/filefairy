import { warnBrowserFailure } from './browser-failure';

export interface SafeJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
}

/**
 * Checks whether an error was thrown because an `AbortController` cancelled an in-flight browser `fetch`.
 */
export function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/**
 * Fetches JSON from a browser endpoint with optional `AbortSignal`, safely parsing JSON bodies even on non-2xx
 * responses without throwing on empty or non-JSON payloads.
 */
export async function fetchJsonSafe<T = unknown>(
  url: string,
  init?: RequestInit
): Promise<SafeJsonResult<T>> {
  const res = init ? await fetch(url, init) : await fetch(url);
  const data = (await res.json().catch(() => null)) as T | null;
  return { ok: res.ok, status: res.status, data };
}

/**
 * Reports non-abort browser fetch failures to the console once so client catch blocks never swallow unexpected errors silently.
 */
export function reportClientFetchError(context: string, error: unknown): boolean {
  if (isAbortError(error)) return false;
  warnBrowserFailure(context, error);
  return true;
}
