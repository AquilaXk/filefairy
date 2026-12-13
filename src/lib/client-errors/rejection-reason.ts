/**
 * Extracts the underlying rejection payload from an `unhandledrejection` DOM event
 * (`PromiseRejectionEvent.reason`) or a wrapped `CustomEvent` (`detail.reason`) while
 * leaving primitives and plain thrown values intact.
 */
export function getUnhandledRejectionError(eventOrValue: unknown): unknown {
  if (eventOrValue === null || (typeof eventOrValue !== 'object' && typeof eventOrValue !== 'function')) {
    return eventOrValue;
  }

  try {
    const candidate = eventOrValue as Record<string, unknown>;
    if ('reason' in candidate) {
      return candidate.reason;
    }

    if ('detail' in candidate) {
      const detail = candidate.detail;
      if (detail !== null && typeof detail === 'object' && 'reason' in detail) {
        return (detail as { reason: unknown }).reason;
      }
    }
  } catch {
    // Hostile getter or cross-origin wrapper: fall back to describing the event object itself.
  }

  return eventOrValue;
}
