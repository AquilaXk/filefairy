const MAX_IF_NONE_MATCH_BYTES = 4096;

/**
 * Computes the signed-URL `Cache-Control` header clamped to both `maxCacheTtlSeconds`
 * and the remaining signature lifetime (`exp - now`).
 */
export function computeSignedCacheControl(params: {
  cacheable: boolean;
  maxCacheTtlSeconds: number;
  expSeconds?: number;
  nowMs?: number;
}): string {
  if (!params.cacheable || !Number.isFinite(params.maxCacheTtlSeconds) || params.maxCacheTtlSeconds <= 0) {
    return 'private, no-store';
  }
  let ttl = Math.floor(params.maxCacheTtlSeconds);
  if (params.expSeconds !== undefined) {
    const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
    const remaining = Math.max(0, Math.floor(params.expSeconds) - nowSeconds);
    ttl = Math.min(ttl, remaining);
  }
  if (ttl <= 0) {
    return 'private, no-store';
  }
  return `private, max-age=${ttl}`;
}

function stripWeakTagPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * Evaluates RFC 9110 Section 13.1.2 weak `If-None-Match` comparison against the current `ETag`.
 * Rejects oversized headers (> 4 KiB), malformed non-comma-separated lists (such as `"wrong"*`), and unclosed quotes in linear O(n) time.
 */
export function matchesIfNoneMatch(headerValue: string | null, currentEtag: string): boolean {
  if (!headerValue || !currentEtag || headerValue.length > MAX_IF_NONE_MATCH_BYTES) {
    return false;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const target = stripWeakTagPrefix(currentEtag.trim());
  if (!target.startsWith('"') || !target.endsWith('"')) return false;

  let index = 0;
  const len = trimmed.length;
  while (index < len) {
    while (index < len && (trimmed[index] === ' ' || trimmed[index] === '\t' || trimmed[index] === ',')) {
      index++;
    }
    if (index >= len) break;

    if (trimmed.startsWith('W/', index)) {
      index += 2;
    }
    if (trimmed[index] !== '"') {
      return false;
    }
    const start = index;
    index++;
    while (index < len && trimmed[index] !== '"') {
      if (trimmed[index] === '\\') {
        index += 2;
      } else {
        index++;
      }
    }
    if (index >= len || trimmed[index] !== '"') {
      return false;
    }
    index++;
    const tag = trimmed.slice(start, index);

    while (index < len && (trimmed[index] === ' ' || trimmed[index] === '\t')) {
      index++;
    }
    if (index < len) {
      if (trimmed[index] !== ',') return false;
      index++;
    }

    if (tag === target) return true;
  }
  return false;
}
