import dns from 'node:dns';
import { NextRequest, NextResponse } from 'next/server';
import { admittingNewFiles } from '@/lib/api/storage-full-response';
import { fetch as undiciFetch } from 'undici';
import { undiciResponseToWeb } from '@/lib/security/safe-fetch';
import { getFormatByMimeType } from '@/lib/format-by-mime-type';
import {
  CUSTOM_HEADER_NAME_REGEX,
  CUSTOM_HEADER_VALUE_REGEX,
  isForbiddenCustomHeader,
} from '@/lib/security/http-headers';
import {
  MAX_REDIRECTS,
  validateUrlForSsrf,
  createSsrfSafeAgent,
  isBlockedIp,
  isPrivateOrRestrictedHost,
  isSsrfBlockedError,
} from '@/lib/security/ssrf';
import { validateApiAccess, authErrorHeaders } from '@/lib/api-keys/guard';
import { declaredBodyBytes, withLinkImportMeter, type DeclaredOverflow, type LinkImportMeter, type MeterVerdict } from '@/lib/api-keys/anonymous-upload-budget';
import { isUnattributedAnonymous } from '@/lib/auth/anonymous-identity';
import { attachmentContentDisposition, parseContentDispositionFilename } from '@/lib/api/content-disposition';
import { codedRefusal, createProblemDetailsResponse, serverFault } from '@/lib/api/problem-details';
import { queueErrorResponse } from '@/lib/api/queue-error-response';
import { readJsonObject } from '@/lib/api/json-body';
import { deadlineErrorResponse, runUnderDeadline } from '@/lib/api/sync-deadline';
import { importDayReachedResponse, importLargerThanLeftResponse, unattributedTransferRefusal, uploadBudgetRefusalResponse } from '@/lib/api/upload-budget-response';
import { acquireSyncSlot, concurrencyLimitResponse } from '@/lib/queue/concurrency-limit';
import { currentJobDeadlineSettings } from '@/lib/queue/job-deadline';
import { formatBytes } from '@/lib/format-bytes';
import { URL_IMPORT_MAX_BYTES, maxFileBytes, planOfCaller, type Plan, type PlanCaller } from '@/lib/plan-limits';
import type { UrlImportErrorCode } from '@/lib/refusal-codes';
import { JobTimeoutError } from '@/lib/types';

export const dynamic = 'force-dynamic';

const refusal = codedRefusal<UrlImportErrorCode>;

/** How long the remote may take to send its headers on each hop; the whole import is held to the synchronous deadline. */
const HEADERS_TIMEOUT_MS = 12_000;
const MS_PER_SECOND = 1000;

/** `filename`, with the extension of its content type when it has none (`.bin` for a type the registry does not list). */
function withExtension(filename: string, contentType: string): string {
  if (filename.includes('.')) return filename;
  const format = getFormatByMimeType(contentType);
  return `${filename}.${format ? format.extension : 'bin'}`;
}

/**
 * The 413 for a file past the limit of an import from a link. The limit is its own and smaller than the plan limit,
 * because the server reads the whole file before the browser has it, so the answer names both and the way to use the larger.
 */
function linkImportTooLarge(caller: PlanCaller | undefined): NextResponse {
  const error =
    `A file imported from a link may be at most ${formatBytes(URL_IMPORT_MAX_BYTES)}. ` +
    `Download it and add it from your device to convert a file of up to ${formatBytes(maxFileBytes(planOfCaller(caller)))}.`;
  return refusal(413, 'file_too_large', error);
}

/** Lets go of the body of an answer the import will not read, so the remote stops sending it. */
function discardBody(res: Response): void {
  res.body?.cancel().catch(() => undefined);
}

/** The answer of the remote after its redirects were followed, each hop checked against the SSRF rules, or the refusal. */
type RemoteAnswer = { res: Response; finalUrl: URL } | { refusal: NextResponse };

/** Distinguishes an internal/restricted SSRF target (403) from an unresolvable public host (502). */
async function classifySsrfOrDnsRefusal(url: URL): Promise<NextResponse> {
  const rawHostname = url.hostname.toLowerCase();
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']') ? rawHostname.slice(1, -1) : rawHostname;
  if (isPrivateOrRestrictedHost(hostname)) {
    return refusal(403, 'address_blocked', 'Requests to internal/private addresses are blocked.');
  }
  try {
    const addresses = await dns.promises.lookup(hostname, { all: true });
    if (addresses && addresses.length > 0 && addresses.some((addr) => isBlockedIp(addr.address))) {
      return refusal(403, 'address_blocked', 'Requests to internal/private addresses are blocked.');
    }
  } catch {
    return refusal(502, 'fetch_failed', 'Failed to resolve remote host.');
  }
  return refusal(502, 'fetch_failed', 'Failed to resolve remote host.');
}

const MAX_CUSTOM_HEADERS = 16;
const MAX_HEADER_NAME_LENGTH = 64;
const MAX_HEADER_VALUE_LENGTH = 2048;

function validateCustomHeaders(raw: unknown): { headers?: Record<string, string>; refusal?: NextResponse } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { refusal: refusal(400, 'invalid_headers', 'Custom headers must be a JSON object.') };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_HEADERS) {
    return { refusal: refusal(400, 'invalid_headers', 'At most 16 custom headers are allowed.') };
  }
  const sanitized: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (typeof value !== 'string') {
      return { refusal: refusal(400, 'invalid_headers', `Header "${key}" value must be a string.`) };
    }
    const lowerKey = key.toLowerCase().trim();
    if (lowerKey.length === 0 || lowerKey.length > MAX_HEADER_NAME_LENGTH || !CUSTOM_HEADER_NAME_REGEX.test(lowerKey)) {
      return { refusal: refusal(400, 'invalid_headers', `Invalid header name "${key}".`) };
    }
    if (value.length > MAX_HEADER_VALUE_LENGTH || !CUSTOM_HEADER_VALUE_REGEX.test(value)) {
      return { refusal: refusal(400, 'invalid_headers', `Invalid header value for "${key}".`) };
    }
    if (isForbiddenCustomHeader(lowerKey)) {
      return { refusal: refusal(400, 'invalid_headers', `Header "${key}" is not permitted.`) };
    }
    sanitized[lowerKey] = value;
  }
  return { headers: sanitized };
}

async function fetchFollowingRedirects(
  url: URL,
  ssrfAgent: ReturnType<typeof createSsrfSafeAgent>,
  signal: AbortSignal,
  customHeaders?: Record<string, string>
): Promise<RemoteAnswer> {
  let currentUrl = url;
  const currentHeaders = { ...(customHeaders ?? {}) };

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    const isValid = await validateUrlForSsrf(currentUrl);
    if (!isValid) {
      return { refusal: await classifySsrfOrDnsRefusal(currentUrl) };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), HEADERS_TIMEOUT_MS);
    let res: Response;
    try {
      res = undiciResponseToWeb(
        await undiciFetch(currentUrl.toString(), {
          dispatcher: ssrfAgent,
          signal: AbortSignal.any([controller.signal, signal]),
          redirect: 'manual',
          headers: {
            'User-Agent': 'FileFairy-Universal-Ingestion/1.0',
            ...currentHeaders,
          },
        })
      );
    } catch (fetchErr: unknown) {
      const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      if (isSsrfBlockedError(fetchErr) || msg.includes('SSRF blocked') || msg.includes('restricted')) {
        return { refusal: refusal(403, 'address_blocked', 'Requests to internal/private addresses are blocked.') };
      }
      if (signal.aborted) throw fetchErr;
      if (controller.signal.aborted) {
        return { refusal: importTimedOut(HEADERS_TIMEOUT_MS) };
      }
      return { refusal: refusal(502, 'fetch_failed', 'Failed to fetch remote URL.') };
    } finally {
      clearTimeout(timeout);
    }

    if (res.status < 300 || res.status >= 400) return { res, finalUrl: currentUrl };
    discardBody(res);

    // Handle redirect manually with recursive DNS/IP validation
    const location = res.headers.get('location');
    if (!location) {
      return { refusal: refusal(502, 'redirect_without_location', `Redirect status ${res.status} missing Location header`) };
    }
    if (redirectCount === MAX_REDIRECTS) {
      return { refusal: refusal(502, 'too_many_redirects', 'Too many redirects encountered.') };
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      return { refusal: refusal(502, 'invalid_redirect', 'Invalid redirect location URL.') };
    }
    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
      return { refusal: refusal(400, 'unsupported_scheme', 'Only HTTP and HTTPS URLs are permitted.') };
    }
    if (nextUrl.username || nextUrl.password) {
      return { refusal: refusal(400, 'invalid_url', 'Redirect URLs with embedded credentials are not permitted.') };
    }
    if (nextUrl.origin !== currentUrl.origin) {
      for (const k of Object.keys(currentHeaders)) {
        delete currentHeaders[k];
      }
    }
    currentUrl = nextUrl;
  }
  return { refusal: refusal(502, 'fetch_failed', 'Failed to fetch remote URL') };
}

/** Who imports: what the refusals of its body name. */
interface ImportCaller {
  caller: PlanCaller;
  plan: Plan;
  instanceUri: string;
}

/** The refusal of a body whose declared length is past the import limit (413) or past what the day has left (429). */
function declaredTooLarge(overflow: DeclaredOverflow, importer: ImportCaller): NextResponse {
  return overflow.kind === 'too-large'
    ? linkImportTooLarge(importer.caller)
    : importLargerThanLeftResponse(overflow.leftBytes, importer.instanceUri, importer.plan);
}

/** The refusal of a body the meter stopped: past the import limit (413), or its day past its budget (429). */
function meterStopped(verdict: Exclude<MeterVerdict, 'ok'>, importer: ImportCaller): NextResponse {
  return verdict === 'too-large' ? linkImportTooLarge(importer.caller) : importDayReachedResponse(importer.instanceUri, importer.plan);
}

/**
 * The body of `res`, every chunk counted by `meter`, or the refusal: a declared length past the import limit or the day
 * before a byte is read, or the verdict of the meter that stopped the body while it was read.
 */
async function readBody(
  res: Response,
  meter: LinkImportMeter,
  importer: ImportCaller,
  signal: AbortSignal
): Promise<{ chunks: Uint8Array[]; totalBytes: number } | { refusal: NextResponse }> {
  const overflow = meter.declared(declaredBodyBytes(res.headers));
  if (overflow) {
    discardBody(res);
    return { refusal: declaredTooLarge(overflow, importer) };
  }

  if (!res.body) {
    return { refusal: refusal(502, 'empty_body', 'Empty response body from remote server') };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const verdict = await meter.count(value.length);
      if (verdict !== 'ok') {
        await reader.cancel();
        return { refusal: meterStopped(verdict, importer) };
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch (streamErr: unknown) {
    await reader.cancel().catch(() => {});
    if (signal.aborted) throw streamErr;
    return { refusal: refusal(502, 'fetch_failed', 'Failed to read response body from remote server.') };
  }
  const verdict = await meter.charge();
  if (verdict !== 'ok') return { refusal: meterStopped(verdict, importer) };
  return { chunks, totalBytes };
}

/** The name a `Content-Disposition` header gives (RFC 6266: `filename*` before `filename`), or '' when it gives none. */
function dispositionFilename(header: string | null): string {
  const name = parseContentDispositionFilename(header);
  // A name is a name, not a path: `../../x` or `dir\x` keeps only its last part, whatever later steps do with it.
  return name.split(/[/\\]/).pop() ?? '';
}

/** Streams buffered chunks without flattening or duplicating the payload into contiguous buffers. */
function chunksReadableStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (index < chunks.length) {
        const next = chunks[index];
        chunks[index] = new Uint8Array(0);
        index += 1;
        if (next && next.byteLength > 0) {
          controller.enqueue(next);
          return;
        }
      }
      controller.close();
    },
    cancel() {
      chunks.length = 0;
    },
  });
}

/** The imported file: its bytes, with the name the remote gave it or the last segment of its address. */
function importedFile(res: Response, finalUrl: URL, chunks: Uint8Array[], totalBytes: number): NextResponse {
  // Determine filename
  let filename = dispositionFilename(res.headers.get('content-disposition'));
  if (!filename) {
    const pathParts = finalUrl.pathname.split('/').filter(Boolean);
    filename = pathParts[pathParts.length - 1] || 'remote_file';
  }

  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  filename = withExtension(filename, contentType);

  return new NextResponse(chunksReadableStream(chunks), {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'X-Filename': encodeURIComponent(filename),
      'Content-Disposition': attachmentContentDisposition(filename),
      'Content-Length': totalBytes.toString(),
    },
  });
}

/** Imports the file at `url`: follows its redirects, refuses an error answer, and reads the body. */
async function importFrom(
  target: { url: URL; headers?: Record<string, string> },
  ssrfAgent: ReturnType<typeof createSsrfSafeAgent>,
  signal: AbortSignal,
  meter: LinkImportMeter,
  importer: ImportCaller
): Promise<NextResponse> {
  const answer = await fetchFollowingRedirects(target.url, ssrfAgent, signal, target.headers);
  if ('refusal' in answer) return answer.refusal;
  const { res, finalUrl } = answer;
  if (!res.ok) {
    discardBody(res);
    return refusal(
      res.status >= 400 && res.status < 500 ? 400 : 502,
      'remote_error',
      `Remote server returned HTTP ${res.status}: ${res.statusText}`,
      { remoteStatus: res.status }
    );
  }
  const body = await readBody(res, meter, importer, signal);
  return 'refusal' in body ? body.refusal : importedFile(res, finalUrl, body.chunks, body.totalBytes);
}

/** The 504 of an import whose remote did not send the whole file within the synchronous deadline. */
function importTimedOut(timeoutMs: number): NextResponse {
  const seconds = Math.ceil(timeoutMs / MS_PER_SECOND);
  return refusal(504, 'fetch_timeout', `The remote server did not send the whole file within ${seconds} seconds.`);
}

/** The link a request names, or the refusal of a body that names none the server may fetch. */
async function importTarget(req: NextRequest): Promise<{ url: URL; headers?: Record<string, string> } | NextResponse> {
  const body = await readJsonObject(req);
  if (!body) return refusal(400, 'invalid_json', 'Invalid JSON request payload.');
  const { url, headers } = body;
  if (!url || typeof url !== 'string') return refusal(400, 'url_required', 'URL is required.');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return refusal(400, 'invalid_url', 'Invalid URL format provided.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return refusal(400, 'unsupported_scheme', 'Only HTTP and HTTPS URLs are permitted.');
  }
  if (parsedUrl.username || parsedUrl.password) {
    return refusal(400, 'invalid_url', 'URLs with embedded credentials are not permitted.');
  }
  const headerValidation = validateCustomHeaders(headers);
  if (headerValidation.refusal) return headerValidation.refusal;
  return { url: parsedUrl, headers: headerValidation.headers };
}

export const POST = admittingNewFiles(async function POST(req: NextRequest) {
  const instanceUri = req.nextUrl?.pathname || '/api/fetch-url';

  // 1. Guard check: Authenticate API key/session or enforce the anonymous IP rate limit. An import costs no conversion
  // (QA decision of 2026-11-02) and needs none left: a caller whose day is used up may still fetch, and is refused at the conversion.
  const auth = await validateApiAccess(req, {
    requiredUnits: 0,
    requiredScope: 'convert:write',
    allowAnonymous: true,
  });

  if (!auth.authorized || !auth.user) {
    return createProblemDetailsResponse(
      auth.status ?? 401,
      auth.error ?? 'Unauthorized',
      instanceUri,
      undefined,
      auth.problemType,
      authErrorHeaders(auth)
    );
  }
  const caller = auth.user;

  // 2. What bounds an import instead of the conversion count (docs/policy-decisions.md, entries 15 and 137): a conversion
  // slot held until the request ends, the caller's daily byte budget, and the synchronous deadline. Visitors no proxy
  // attributes would share one budget, so they are refused as their uploads are.
  if (isUnattributedAnonymous(caller.id)) return unattributedTransferRefusal(instanceUri);
  let releaseSlot: (() => void) | undefined;
  const ssrfAgent = createSsrfSafeAgent();
  try {
    const slot = await acquireSyncSlot(caller.id, caller.tier);
    if (!slot.granted) return concurrencyLimitResponse(slot.limit, instanceUri);
    releaseSlot = slot.release;

    const target = await importTarget(req);
    if ('status' in target) return target;
    const importer: ImportCaller = { caller, plan: planOfCaller(caller), instanceUri };
    // The whole import, headers and body, runs under the synchronous deadline (SYNC_DEADLINE_MAX_MS). An import that
    // ended is charged before the answer; one cut off is charged once it has stopped reading, without holding the answer.
    const { syncMaxMs } = currentJobDeadlineSettings();
    const imported = await runUnderDeadline(req, syncMaxMs, (limits) =>
      withLinkImportMeter({ owner: caller.id, plan: importer.plan, limitBytes: URL_IMPORT_MAX_BYTES, deadlineMs: syncMaxMs }, (meter) =>
        importFrom(target, ssrfAgent, limits.signal, meter, importer)
      )
    );
    return 'refusal' in imported ? uploadBudgetRefusalResponse(imported.refusal, instanceUri, importer.plan) : imported.result;
  } catch (err: unknown) {
    const queueProblem = queueErrorResponse(err, instanceUri);
    if (queueProblem) return queueProblem;
    if (err instanceof JobTimeoutError) return importTimedOut(err.timeoutMs);
    return deadlineErrorResponse(err, instanceUri) ?? serverFault<UrlImportErrorCode>('fetch-url', err, 'Failed to fetch remote URL', 'fetch_failed');
  } finally {
    ssrfAgent.close().catch(() => {});
    releaseSlot?.();
  }
});
