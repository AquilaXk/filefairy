/**
 * Whether the browser says the request came from a page of this site. A browser sending Fetch Metadata sets
 * `Sec-Fetch-Site: same-origin`; an older browser sends an `Origin` matching the `Host` header. Requests with
 * neither are treated as not coming from a page of this site.
 */
export function isFromOwnPage(req: Request): boolean {
  const site = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (site) return site === 'same-origin';
  const origin = req.headers.get('origin')?.trim();
  const host = req.headers.get('host')?.trim();
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host.toLowerCase();
  } catch {
    return false;
  }
}
