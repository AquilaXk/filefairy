import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { hostKey, isInternalHostName, ImageFetchRefusal, SUPPORTED_TYPES_TEXT, sniffImageType, type FetchedImage } from './html-image-types';
import { isPublicAddress } from './public-address';

/**
 * Fetches one image for an HTML document. This module is run only by the fetcher child process
 * (html-image-fetch-child.ts), never by the worker itself; the session that drives the child is html-image-fetch.ts.
 *
 * Guards against request forgery:
 * - Only absolute http and https URLs, without credentials, on port 80 or 443.
 * - The host is resolved once, through a resolver that can be cancelled, and every answer must be a public address
 *   (see public-address.ts). The connection is pinned to those answers through the socket's lookup, so a second answer
 *   from the name server is never used, and the peer address of the connected socket is checked again. Host names that
 *   only exist inside a network are refused without resolving them.
 * - Redirects are followed by hand, a few at most, and every hop goes through the same checks.
 * - No proxy from the environment, no cookies, no credentials, no referrer, no compression.
 * - The body is read up to a size cap, within a time cap, and must carry a PNG, JPEG, GIF or WebP signature.
 */

/** How an address, a port and a host name are looked up and judged. Production uses the defaults; tests replace parts. */
export interface ImageFetchEnvironment {
  resolve(hostname: string, signal: AbortSignal): Promise<string[]>;
  permitAddress(address: string): boolean;
  permitPort(port: number): boolean;
  /** Test-only PEM CA for local HTTPS tunnel verification; unset in production. */
  ca?: string | Buffer;
}

const DEFAULT_PORTS: ReadonlySet<number> = new Set([80, 443]);
/** Milliseconds one query of the resolver waits for a name server, and how many times it asks. */
const RESOLVER_QUERY_TIMEOUT_MS = 2500;
const RESOLVER_TRIES = 2;

/** The A and AAAA records of a host. The queries run in the resolver library, not on the shared thread pool, and are cancelled with the signal. */
async function resolveWithResolver(hostname: string, signal: AbortSignal): Promise<string[]> {
  const resolver = new dns.promises.Resolver({ timeout: RESOLVER_QUERY_TIMEOUT_MS, tries: RESOLVER_TRIES });
  const cancel = (): void => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
    return [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

const productionEnvironment: ImageFetchEnvironment = {
  resolve: resolveWithResolver,
  permitAddress: isPublicAddress,
  permitPort: (port) => DEFAULT_PORTS.has(port),
};

let environment: ImageFetchEnvironment = productionEnvironment;

/**
 * Replaces parts of the lookup and address rules for the length of a test. Returns the function that puts the
 * production rules back. Nothing in the product calls this.
 */
export function overrideImageFetchEnvironment(overrides: Partial<ImageFetchEnvironment>): () => void {
  const previous = environment;
  environment = { ...productionEnvironment, ...overrides };
  return () => {
    environment = previous;
  };
}

/** Socket errors that say the host cannot be reached at all, so another request to it would wait or fail the same way. */
const UNREACHABLE_CODES: ReadonlySet<string> = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const OCTET_STREAM_TYPES: ReadonlySet<string> = new Set(['application/octet-stream', 'binary/octet-stream']);
const ACCEPT_HEADER = 'image/png,image/jpeg,image/gif,image/webp';
const USER_AGENT = 'EasyConvert-HTML-Image-Loader';
const NOT_PUBLIC = 'the host is not a public address';
const GATE_REFUSAL_HEADER = 'x-capture-gate';

function bareHostname(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function portOf(url: URL): number {
  if (url.port !== '') return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

/** Whether a socket error (or any of the errors of an address-family race) is one of UNREACHABLE_CODES. */
function isUnreachable(error: Error): boolean {
  const { code, errors } = error as { code?: unknown; errors?: unknown };
  if (typeof code === 'string' && UNREACHABLE_CODES.has(code)) return true;
  return Array.isArray(errors) && errors.some((inner) => inner instanceof Error && isUnreachable(inner));
}

function timedOut(): ImageFetchRefusal {
  return new ImageFetchRefusal('loading the image took too long');
}

function parseHttpUrl(text: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(text, base);
  } catch {
    throw new ImageFetchRefusal('the reference is not an absolute http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ImageFetchRefusal('only absolute http or https URLs are loaded');
  if (base === undefined && !/^https?:\/\//i.test(text.trim())) throw new ImageFetchRefusal('only absolute http or https URLs are loaded');
  if (url.username !== '' || url.password !== '') throw new ImageFetchRefusal('URLs with credentials are not loaded');
  if (!environment.permitPort(portOf(url))) throw new ImageFetchRefusal('the port is not allowed (only 80 and 443 are loaded)');
  return url;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(timedOut());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** The addresses to connect to: every answer of the name server must be public, or none is used. */
async function checkedAddresses(url: URL, signal: AbortSignal): Promise<string[]> {
  const host = bareHostname(url);
  if (net.isIP(host) !== 0) {
    if (!environment.permitAddress(host)) throw new ImageFetchRefusal(NOT_PUBLIC);
    return [host];
  }
  if (isInternalHostName(host)) throw new ImageFetchRefusal('the host name is not allowed');
  let answers: string[];
  try {
    answers = await raceAbort(environment.resolve(host, signal), signal);
  } catch (error) {
    if (error instanceof ImageFetchRefusal) throw error;
    throw new ImageFetchRefusal('the host could not be resolved', hostKey(url));
  }
  if (answers.length === 0) throw new ImageFetchRefusal('the host could not be resolved', hostKey(url));
  if (!answers.every((address) => environment.permitAddress(address))) throw new ImageFetchRefusal(NOT_PUBLIC);
  return answers;
}

/** A lookup that answers with the addresses that were checked, whatever the name server says now. */
function pinnedLookup(addresses: readonly string[]): net.LookupFunction {
  const records = addresses.map((address) => ({ address, family: net.isIP(address) }));
  return (_hostname, options, callback) => {
    if (options.all) {
      (callback as (error: null, all: typeof records) => void)(null, records);
      return;
    }
    callback(null, records[0].address, records[0].family);
  };
}

interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function request(url: URL, addresses: readonly string[], signal: AbortSignal, connectTimeoutMs: number): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const host = bareHostname(url);
    const options: https.RequestOptions = {
      host,
      port: portOf(url),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        host: url.host,
        accept: ACCEPT_HEADER,
        'accept-encoding': 'identity',
        'user-agent': USER_AGENT,
        connection: 'close',
      },
      agent: secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }),
      lookup: pinnedLookup(addresses),
      signal,
      ...(secure && net.isIP(host) === 0 ? { servername: host } : {}),
    };
    const req = (secure ? https : http).request(options, (response) => {
      resolve({ status: response.statusCode ?? 0, headers: response.headers, stream: response });
    });
    req.on('socket', (socket) => {
      const check = (): void => {
        if (!environment.permitAddress(socket.remoteAddress ?? '')) req.destroy(new ImageFetchRefusal(NOT_PUBLIC));
      };
      if (!socket.connecting) {
        check();
        return;
      }
      // A host that drops the connection attempts would otherwise hold the fetch until the time of the whole fetch is spent.
      const connectTimer = setTimeout(
        () => req.destroy(new ImageFetchRefusal('the server did not accept the connection in time', hostKey(url))),
        connectTimeoutMs
      );
      socket.once('close', () => clearTimeout(connectTimer));
      socket.once('connect', () => {
        clearTimeout(connectTimer);
        check();
      });
    });
    req.on('error', (error) => {
      if (error instanceof ImageFetchRefusal) reject(error);
      else if (signal.aborted) reject(timedOut());
      else reject(new ImageFetchRefusal('the server could not be reached', isUnreachable(error) ? hostKey(url) : undefined));
    });
    req.end();
  });
}

async function readBody(response: Response, limit: number, signal: AbortSignal, tooLarge: ImageFetchRefusal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response.stream as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > limit) throw tooLarge;
      chunks.push(chunk);
    }
  } catch (error) {
    response.stream.destroy();
    if (error instanceof ImageFetchRefusal) throw error;
    throw signal.aborted ? timedOut() : new ImageFetchRefusal('the server could not be reached');
  }
  return Buffer.concat(chunks);
}

function declaredLength(headers: http.IncomingHttpHeaders): number | null {
  const value = headers['content-length'];
  if (value === undefined || !/^\d+$/.test(value)) return null;
  return Number(value);
}

function assertImageContentType(headers: http.IncomingHttpHeaders): void {
  const type = (headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type === '' || type.startsWith('image/') || OCTET_STREAM_TYPES.has(type)) return;
  throw new ImageFetchRefusal(`the response is not a ${SUPPORTED_TYPES_TEXT} image`);
}

async function readImage(response: Response, options: FetchOptions, signal: AbortSignal): Promise<FetchedImage> {
  if (response.status !== 200) {
    response.stream.destroy();
    throw new ImageFetchRefusal(`the server answered with status ${response.status}`);
  }
  const encoding = (response.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (encoding !== 'identity') {
    response.stream.destroy();
    throw new ImageFetchRefusal('the response is compressed, which is not loaded');
  }
  try {
    assertImageContentType(response.headers);
  } catch (error) {
    response.stream.destroy();
    throw error;
  }
  const tooLarge = new ImageFetchRefusal(options.tooLargeReason);
  const length = declaredLength(response.headers);
  if (length !== null && length > options.maxBytes) {
    response.stream.destroy();
    throw tooLarge;
  }
  const bytes = await readBody(response, options.maxBytes, signal, tooLarge);
  const mime = sniffImageType(bytes);
  if (mime === null) throw new ImageFetchRefusal(`the response is not a ${SUPPORTED_TYPES_TEXT} image`);
  return { bytes, mime };
}

function singleHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value.trim().toLowerCase();
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') return value[0].trim().toLowerCase();
  return undefined;
}

function refusalFromGateHeader(reason: string | undefined, url: URL): ImageFetchRefusal {
  switch (reason) {
    case 'blocked':
    case 'peer':
      return new ImageFetchRefusal(NOT_PUBLIC);
    case 'port':
      return new ImageFetchRefusal('the port is not allowed (only 80 and 443 are loaded)');
    case 'unresolved':
      return new ImageFetchRefusal('the host could not be resolved', hostKey(url));
    case 'connect-timeout':
      return new ImageFetchRefusal('the server did not accept the connection in time', hostKey(url));
    case 'unreachable':
      return new ImageFetchRefusal('the server could not be reached', hostKey(url));
    case 'malformed':
    case 'method':
    case 'scheme':
      return new ImageFetchRefusal('only absolute http or https URLs are loaded');
    case 'limit':
      return new ImageFetchRefusal('the image could not be loaded');
    default:
      return new ImageFetchRefusal('the server could not be reached');
  }
}

function requestHeadersFor(url: URL): http.OutgoingHttpHeaders {
  return {
    host: url.host,
    accept: ACCEPT_HEADER,
    'accept-encoding': 'identity',
    'user-agent': USER_AGENT,
    connection: 'close',
  };
}

function requestHttpViaProxySocket(url: URL, proxySocket: string, signal: AbortSignal): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) {
      reject(timedOut());
      return;
    }
    const req = http.request(
      {
        socketPath: proxySocket,
        method: 'GET',
        path: `${url.origin}${url.pathname}${url.search}`,
        headers: requestHeadersFor(url),
        agent: false,
        signal,
      },
      (response) => {
        const gateReason = singleHeaderValue(response.headers[GATE_REFUSAL_HEADER]);
        if (gateReason !== undefined) {
          response.destroy();
          reject(refusalFromGateHeader(gateReason, url));
          return;
        }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, stream: response });
      }
    );
    req.on('error', (error) => {
      if (error instanceof ImageFetchRefusal) reject(error);
      else if (signal.aborted) reject(timedOut());
      else reject(new ImageFetchRefusal('the server could not be reached'));
    });
    req.end();
  });
}

function requestHttpsViaProxySocket(url: URL, proxySocket: string, signal: AbortSignal): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) {
      reject(timedOut());
      return;
    }
    const authority = `${url.hostname}:${portOf(url)}`;
    const host = bareHostname(url);
    let settled = false;
    let tunnelSocket: net.Socket | undefined;
    let tlsSocket: tls.TLSSocket | undefined;
    let innerReq: http.ClientRequest | undefined;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = (): void => {
      connectReq.destroy();
      innerReq?.destroy();
      tlsSocket?.destroy();
      tunnelSocket?.destroy();
      finish(() => reject(timedOut()));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const connectReq = http.request({
      socketPath: proxySocket,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, connection: 'close' },
      agent: false,
      signal,
    });
    connectReq.once('connect', (res, socket, head) => {
      if (settled || signal.aborted) {
        socket.destroy();
        finish(() => reject(timedOut()));
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(refusalFromGateHeader(singleHeaderValue(res.headers[GATE_REFUSAL_HEADER]), url)));
        return;
      }
      tunnelSocket = socket;
      const failTunnel = (): void => {
        innerReq?.destroy();
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        finish(() => reject(signal.aborted ? timedOut() : new ImageFetchRefusal('the server could not be reached')));
      };
      socket.on('error', failTunnel);
      if (head.length > 0) socket.unshift(head);
      tlsSocket = tls.connect({
        socket,
        rejectUnauthorized: true,
        ...(net.isIP(host) === 0
          ? { servername: host }
          : { checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(host, cert) }),
        ...(environment.ca ? { ca: environment.ca } : {}),
      });
      tlsSocket.on('error', failTunnel);
      tlsSocket.once('close', () => {
        if (!settled) failTunnel();
      });
      innerReq = http.request(
        {
          method: 'GET',
          path: `${url.pathname}${url.search}`,
          headers: requestHeadersFor(url),
          // Omit `agent` so Node calls `createConnection` directly instead of constructing a default Agent.
          createConnection: () => tlsSocket!,
          signal,
        },
        (response) => {
          finish(() => resolve({ status: response.statusCode ?? 0, headers: response.headers, stream: response }));
        }
      );
      innerReq.on('error', (error) => {
        tlsSocket?.destroy();
        tunnelSocket?.destroy();
        if (error instanceof ImageFetchRefusal) finish(() => reject(error));
        else if (signal.aborted) finish(() => reject(timedOut()));
        else finish(() => reject(new ImageFetchRefusal('the server could not be reached')));
      });
      innerReq.end();
    });
    connectReq.once('response', (res) => {
      res.destroy();
      finish(() => reject(refusalFromGateHeader(singleHeaderValue(res.headers[GATE_REFUSAL_HEADER]), url)));
    });
    connectReq.on('error', (error) => {
      if (error instanceof ImageFetchRefusal) finish(() => reject(error));
      else if (signal.aborted) finish(() => reject(timedOut()));
      else finish(() => reject(new ImageFetchRefusal('the server could not be reached')));
    });
    connectReq.end();
  });
}

function requestViaProxySocket(url: URL, proxySocket: string, signal: AbortSignal): Promise<Response> {
  return url.protocol === 'https:'
    ? requestHttpsViaProxySocket(url, proxySocket, signal)
    : requestHttpViaProxySocket(url, proxySocket, signal);
}

export interface FetchOptions {
  /** Most bytes the body may have. */
  maxBytes: number;
  /** The reason reported when the body is larger than `maxBytes`. */
  tooLargeReason: string;
  /** Longest the whole fetch may take, redirects included. */
  timeoutMs: number;
  /** Longest a connection may take to be accepted, per request. */
  connectTimeoutMs: number;
  maxRedirects: number;
  /** Host-side AF_UNIX SSRF gate socket path. When set, every HTTP/HTTPS hop routes through the gate with no direct network I/O. */
  proxySocket?: string;
}

/** The image at an absolute http or https URL. Rejects with ImageFetchRefusal. */
export async function fetchImage(reference: string, options: FetchOptions): Promise<FetchedImage> {
  let url = parseHttpUrl(reference);
  const signal = AbortSignal.timeout(options.timeoutMs);
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    if (options.proxySocket !== undefined) {
      const host = bareHostname(url);
      if (net.isIP(host) === 0 && isInternalHostName(host)) throw new ImageFetchRefusal('the host name is not allowed');
      response = await requestViaProxySocket(url, options.proxySocket, signal);
    } else {
      const addresses = await checkedAddresses(url, signal);
      response = await request(url, addresses, signal, options.connectTimeoutMs);
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      response.stream.destroy();
      if (redirects >= options.maxRedirects) throw new ImageFetchRefusal(`the image redirects more than ${options.maxRedirects} times`);
      const location = response.headers.location;
      if (!location) throw new ImageFetchRefusal('the redirect names no location');
      url = parseHttpUrl(location, url);
      continue;
    }
    return readImage(response, options, signal);
  }
}
