import { warnBrowserFailure } from './browser-failure';
import {
  FetchJsonError,
  fetchJson,
  fetchJsonSafe,
  isAbortError,
  sanitizeUrlPath,
  type FetchJsonErrorKind,
  type FetchJsonFailureLog,
  type FetchJsonOptions,
  type FetchJsonSafeOptions,
  type SafeJsonResult,
} from './http/fetch-json';

export {
  FetchJsonError,
  fetchJson,
  fetchJsonSafe,
  isAbortError,
  sanitizeUrlPath,
  type FetchJsonErrorKind,
  type FetchJsonFailureLog,
  type FetchJsonOptions,
  type FetchJsonSafeOptions,
  type SafeJsonResult,
};

/**
 * Browser-safe `fetchJson` wrapper that routes non-abort failures to `warnBrowserFailure` (policy #141)
 * unless the caller supplies its own `onError` handler.
 */
export function fetchClientJson<T = unknown>(url: string, options?: FetchJsonOptions<T>): Promise<T> {
  const onError =
    options?.onError ??
    ((info: FetchJsonFailureLog) => {
      warnBrowserFailure(info.context ?? `Request to ${info.urlPath} failed`, info.message);
    });
  return fetchJson<T>(url, { ...options, onError });
}

/**
 * Reports non-abort browser fetch failures to the console once so client catch blocks never swallow unexpected errors silently.
 */
export function reportClientFetchError(context: string, error: unknown): boolean {
  if (isAbortError(error)) return false;
  warnBrowserFailure(context, error);
  return true;
}
