/**
 * Reads the API key an API request carries, if any. Kept in its own module so public routes that only
 * check whether a caller sent a key (GET /api/health) do not load the key store and auth graph.
 */
export function extractApiKeySecret(request: Request): string | null {
  if (!request?.headers || typeof request.headers.get !== 'function') {
    return null;
  }
  const customHeader = request.headers.get('x-api-key');
  if (customHeader) {
    return customHeader.trim();
  }

  const authHeader = request.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.substring(7).trim();
    if (token.startsWith('ec_live_') || token.startsWith('ff_sandbox_')) {
      return token;
    }
  }

  return null;
}
