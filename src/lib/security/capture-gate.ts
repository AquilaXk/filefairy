import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { isBlockedIp, ssrfSafeLookup } from './ssrf';

/**
 * The gate every network request of a website capture goes through. The browser that renders the page is started with this proxy as
 * its only route (and with no resolver of its own), so each navigation, each redirect it follows, each image, script, frame and
 * fetch the page makes arrives here as a CONNECT (for HTTPS, WebSocket and anything else it tunnels) or as an absolute-URI request
 * (plain HTTP), and nothing reaches the network without passing the checks below:
 *
 * - Only HTTP and HTTPS ports (80 and 443). Methods and request forms a proxy has no use for are refused.
 * - The host is resolved here, once, through `ssrfSafeLookup` (the guard of every other outbound request of the project: a restricted
 *   name, a numeric host in any form, and any answer in a private, loopback, link-local, metadata, documentation, multicast or
 *   otherwise non-global range, with every IPv6 form that carries an IPv4 address, refuse the whole request). The connection is then
 *   made to the address that check returned, by address, so the name is never resolved a second time and a name server that changes
 *   its answer between the check and the connect (DNS rebinding) is not asked again. The peer address of the connected socket is
 *   checked once more.
 * - A redirect is never followed here: the 3xx answer goes back to the browser, which asks for the new address through this gate
 *   again, so every hop is checked like the first.
 * - Per capture: a cap on open connections, on the bytes relayed, and an idle time for each socket. The gate listens on the loopback
 *   interface or a permissioned AF_UNIX socket path.
 */

const HTTP_PORT = 80;
const HTTPS_PORT = 443;
const FORBIDDEN = 403;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
export const GATE_REFUSAL_HEADER = 'x-capture-gate';
const REFUSAL_HEADER = GATE_REFUSAL_HEADER;
const UNREACHABLE_SOCKET_CODES: ReadonlySet<string> = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);
const MAX_RECORDED_REFUSALS = 100;
const DEFAULT_MAX_CONNECTIONS = 64;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_IDLE_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_PORT = 65_535;
const MAX_CANDIDATE_TARGETS = 16;
const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'linux' ? 107 : 103;
const UNIX_SOCKET_MODE = 0o600;
/** `host:port` of a CONNECT: a name or an IPv4 address, or an IPv6 address in brackets; no user information, path or whitespace. */
const AUTHORITY = /^(\[[0-9a-fA-F:.]+(?:%[0-9A-Za-z._~-]+)?\]|[^\s:@/\\?#[\]]+):(\d{1,5})$/;
const HOP_BY_HOP: ReadonlySet<string> = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive', 'te', 'trailer', 'upgrade']);

/** Why the gate refused a request. */
export type GateRefusalReason =
  | 'malformed' // the request is not one a proxy serves (no authority, credentials in the address, a path where an address belongs)
  | 'method' // not CONNECT and not a request with an absolute http URL
  | 'scheme' // an absolute URL that is not http
  | 'port' // a port other than 80 and 443
  | 'blocked' // a restricted host, or an answer in a restricted range
  | 'unresolved' // the name has no address
  | 'limit' // too many connections or too many bytes
  | 'peer'; // the socket connected to an address the check did not return

export interface GateRefusal {
  host: string;
  port: number;
  reason: GateRefusalReason;
}

/** The address a request was vetted to and is connected to. */
export interface GateTarget {
  address: string;
  family: number;
  port: number;
}

/** Parts of the checks and of the connection that a test replaces; the product uses the defaults. */
export interface CaptureGateOptions {
  lookup?: net.LookupFunction;
  permitPort?: (port: number) => boolean;
  dial?: (target: GateTarget) => net.Socket;
  maxConnections?: number;
  maxBytes?: number;
  idleMs?: number;
  connectTimeoutMs?: number;
  /** Filesystem AF_UNIX socket path to listen on instead of an ephemeral TCP loopback port. */
  socketPath?: string;
  /** Unref the listening server so an idle session gate does not keep the Node event loop alive. */
  unref?: boolean;
}

export interface CaptureGate {
  /** The loopback port of the proxy (0 when listening on `socketPath`), for the browser's `--proxy-server`. */
  readonly port: number;
  /** The AF_UNIX socket path when the gate listens on a local domain socket. */
  readonly socketPath?: string;
  /** Every refusal so far (the first 100), in order. */
  readonly refusals: readonly GateRefusal[];
  /** Bytes relayed in both directions. */
  bytes(): number;
  /** Connections and requests the gate passed on. */
  readonly passed: readonly GateTarget[];
  close(): Promise<void>;
}

class GateError extends Error {
  constructor(readonly reason: GateRefusalReason) {
    super(reason);
  }
}

class GateConnectTimeoutError extends Error {}

function isUnreachableSocketError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, errors } = error as { code?: unknown; errors?: unknown };
  if (typeof code === 'string' && UNREACHABLE_SOCKET_CODES.has(code)) return true;
  return Array.isArray(errors) && errors.some((inner) => isUnreachableSocketError(inner));
}

function dialFailureHeaderReason(error: unknown): string {
  if (error instanceof GateError) return error.reason;
  if (error instanceof GateConnectTimeoutError) return 'connect-timeout';
  if (isUnreachableSocketError(error)) return 'unreachable';
  return 'upstream';
}

const defaultPermitPort = (port: number): boolean => port === HTTP_PORT || port === HTTPS_PORT;

function defaultDial(target: GateTarget): net.Socket {
  const socket = net.connect({ host: target.address, port: target.port, family: target.family });
  socket.once('connect', () => {
    // The check ran on the answer of the name server; the socket must be at that address (and so at a public one).
    const peer = socket.remoteAddress ?? '';
    if (isBlockedIp(peer) || peer.toLowerCase() !== target.address.toLowerCase()) socket.destroy(new GateError('peer'));
  });
  return socket;
}

function lookupAll(lookup: net.LookupFunction, host: string): Promise<GateTarget[]> {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (error, addresses) => {
      if (error) {
        const refused = (error as NodeJS.ErrnoException).code === 'ESSRFBLOCKED' && !/could not resolve/.test(error.message);
        reject(new GateError(refused ? 'blocked' : 'unresolved'));
        return;
      }
      const list = (Array.isArray(addresses) ? addresses : []) as Array<{ address: string; family: number }>;
      if (list.length === 0) reject(new GateError('unresolved'));
      else resolve(list.map(({ address, family }) => ({ address, family, port: 0 })));
    });
  });
}

function bareHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function uniqueTargets(addresses: ReadonlyArray<GateTarget>, port: number): GateTarget[] {
  const seen = new Set<string>();
  const targets: GateTarget[] = [];
  for (const entry of addresses) {
    const family = entry.family === 4 || entry.family === 6 ? entry.family : net.isIP(entry.address);
    const key = `${entry.address.toLowerCase()}:${family}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ address: entry.address, family, port });
    if (targets.length >= MAX_CANDIDATE_TARGETS) break;
  }
  return targets;
}

function buildForwardHeaders(incoming: http.IncomingHttpHeaders, hostHeader: string): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!HOP_BY_HOP.has(name) && name !== 'host') headers[name] = value;
  }
  headers.host = hostHeader;
  return headers;
}

function buildAnswerHeaders(incoming: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!HOP_BY_HOP.has(name) && name !== REFUSAL_HEADER) headers[name] = value;
  }
  return headers;
}

interface DialFallbackContext {
  host: string;
  port: number;
  connectTimeoutMs: number;
  idleMs: number;
  dial: (target: GateTarget) => net.Socket;
  track: (socket: net.Socket) => void;
  recordPassed: (target: GateTarget) => void;
  recordRefusal: (host: string, port: number, reason: GateRefusalReason) => void;
  isStopped: () => boolean;
}

interface DialFallbackCallbacks {
  onConnected: (socket: net.Socket) => void;
  onFailed: (error: unknown) => void;
}

/** What the attempts of one `dialWithFallback` share: the socket and timer of the attempt in flight, and whether the caller cancelled. */
interface DialState {
  cancelled: boolean;
  activeSocket: net.Socket | null;
  activeTimer: NodeJS.Timeout | null;
}

interface DialAttemptEnv {
  state: DialState;
  ctx: DialFallbackContext;
  callbacks: DialFallbackCallbacks;
  isStopped: () => boolean;
}

/** Watches one connecting socket until it connects, fails or times out; a failure that is not fatal calls `next`. */
function superviseAttempt(env: DialAttemptEnv, socket: net.Socket, attemptTimeoutMs: number, next: (error: unknown) => void): void {
  const { state, ctx, callbacks, isStopped } = env;
  state.activeSocket = socket;
  ctx.track(socket);
  socket.setTimeout(0);

  let settled = false;
  const clearTimer = (): void => {
    if (state.activeTimer === null) return;
    clearTimeout(state.activeTimer);
    state.activeTimer = null;
  };

  const failAttempt = (error: unknown, fatal: boolean): void => {
    if (settled) return;
    settled = true;
    clearTimer();
    socket.removeListener('connect', onConnect);
    socket.removeListener('error', onError);
    socket.removeListener('close', onClose);
    socket.on('error', () => undefined);
    socket.destroy();
    if (state.activeSocket === socket) state.activeSocket = null;
    if (fatal || isStopped()) callbacks.onFailed(error);
    else next(error);
  };

  const onConnect = (): void => {
    if (settled || socket.destroyed) return;
    if (isStopped()) {
      failAttempt(new GateError('limit'), true);
      return;
    }
    settled = true;
    clearTimer();
    socket.removeListener('connect', onConnect);
    socket.removeListener('close', onClose);
    if (state.activeSocket === socket) state.activeSocket = null;
    socket.setTimeout(ctx.idleMs);
    callbacks.onConnected(socket);
    socket.removeListener('error', onError);
  };

  const onError = (error: unknown): void => {
    if (settled) return;
    if (error instanceof GateError) {
      ctx.recordRefusal(ctx.host, ctx.port, error.reason);
      failAttempt(error, true);
      return;
    }
    failAttempt(error, false);
  };

  const onClose = (): void => {
    failAttempt(new Error('Connection closed before connect'), false);
  };

  state.activeTimer = setTimeout(() => {
    failAttempt(new GateConnectTimeoutError('Connect timeout'), false);
  }, attemptTimeoutMs);

  socket.once('connect', onConnect);
  socket.on('error', onError);
  socket.once('close', onClose);

  if (!socket.connecting && socket.remoteAddress !== undefined && !socket.destroyed) {
    onConnect();
  }
}

function cancelDial(state: DialState): void {
  state.cancelled = true;
  if (state.activeTimer !== null) {
    clearTimeout(state.activeTimer);
    state.activeTimer = null;
  }
  if (state.activeSocket !== null) {
    const sock = state.activeSocket;
    state.activeSocket = null;
    sock.on('error', () => undefined);
    sock.destroy();
  }
}

function dialWithFallback(
  targets: readonly GateTarget[],
  ctx: DialFallbackContext,
  callbacks: DialFallbackCallbacks
): () => void {
  const deadline = Date.now() + ctx.connectTimeoutMs;
  const state: DialState = { cancelled: false, activeSocket: null, activeTimer: null };
  const isStopped = (): boolean => state.cancelled || ctx.isStopped();
  const env: DialAttemptEnv = { state, ctx, callbacks, isStopped };

  const tryAt = (index: number, lastError?: unknown): void => {
    if (isStopped()) {
      callbacks.onFailed(new GateError('limit'));
      return;
    }
    if (index >= targets.length) {
      callbacks.onFailed(lastError ?? new Error('All target addresses failed'));
      return;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      callbacks.onFailed(lastError ?? new GateConnectTimeoutError('Connect timeout'));
      return;
    }
    const attemptTimeoutMs = Math.max(1, Math.floor(remainingMs / (targets.length - index)));
    const target = targets[index];
    ctx.recordPassed(target);

    let socket: net.Socket;
    try {
      socket = ctx.dial(target);
    } catch (error) {
      if (error instanceof GateError) {
        ctx.recordRefusal(ctx.host, ctx.port, error.reason);
        callbacks.onFailed(error);
        return;
      }
      tryAt(index + 1, error);
      return;
    }
    superviseAttempt(env, socket, attemptTimeoutMs, (error) => tryAt(index + 1, error));
  };

  tryAt(0);

  return () => cancelDial(state);
}

/** The state and checks of one running gate that its request handlers share. */
interface GateRuntime {
  idleMs: number;
  isClosed: () => boolean;
  refuse: (host: string, port: number, reason: GateRefusalReason) => void;
  /** All vetted candidate addresses for `host:port`, or a GateError saying why not. Resolves once. */
  vet: (host: string, port: number) => Promise<GateTarget[]>;
  track: (socket: net.Socket) => void;
  dialContext: (host: string, port: number, isAborted: () => boolean) => DialFallbackContext;
}

/** Ends a tunnel the upstream failed before it answered; a client that already got bytes is only destroyed by the caller. */
function endWithBadGateway(clientSocket: net.Socket, reason?: string): void {
  if (!clientSocket.destroyed && clientSocket.writable && !clientSocket.bytesWritten) {
    const header = reason ? `${REFUSAL_HEADER}: ${reason}\r\n` : '';
    clientSocket.end(`HTTP/1.1 ${BAD_GATEWAY} Bad Gateway\r\n${header}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function openTunnel(rt: GateRuntime, host: string, port: number, targets: GateTarget[], clientSocket: net.Socket, head: Buffer): void {
  if (rt.isClosed() || clientSocket.destroyed) return;
  let cancelDial: (() => void) | undefined;
  let upstreamSocket: net.Socket | undefined;
  const onClientClose = (): void => {
    cancelDial?.();
    upstreamSocket?.destroy();
  };
  clientSocket.once('close', onClientClose);
  cancelDial = dialWithFallback(targets, rt.dialContext(host, port, () => clientSocket.destroyed), {
    onConnected: (upstream) => {
      if (rt.isClosed() || clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      upstreamSocket = upstream;
      upstream.on('error', (error) => {
        if (error instanceof GateError) rt.refuse(host, port, error.reason);
        endWithBadGateway(clientSocket, dialFailureHeaderReason(error));
        clientSocket.destroy();
      });
      upstream.once('close', () => clientSocket.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    },
    onFailed: (error) => {
      clientSocket.removeListener('close', onClientClose);
      endWithBadGateway(clientSocket, dialFailureHeaderReason(error));
      clientSocket.destroy();
    },
  });
}

function handleConnect(rt: GateRuntime, request: http.IncomingMessage, clientSocket: net.Socket, head: Buffer): void {
  rt.track(clientSocket);
  clientSocket.on('error', () => clientSocket.destroy());
  const match = AUTHORITY.exec(request.url ?? '');
  const host = match?.[1] ?? '';
  const port = match ? Number(match[2]) : 0;
  const deny = (reason: GateRefusalReason): void => {
    rt.refuse(host || '(none)', port, reason);
    clientSocket.resume();
    clientSocket.end(`HTTP/1.1 ${reason === 'malformed' ? BAD_REQUEST : FORBIDDEN} Refused\r\n${REFUSAL_HEADER}: ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  if (!match) {
    deny('malformed');
    return;
  }
  rt.vet(host, port).then(
    (targets) => openTunnel(rt, host, port, targets, clientSocket, head),
    (error: unknown) => deny(error instanceof GateError ? error.reason : 'unresolved')
  );
}

function relayRequest(rt: GateRuntime, request: http.IncomingMessage, response: http.ServerResponse, url: URL, port: number, targets: GateTarget[]): void {
  if (rt.isClosed() || response.destroyed || request.socket.destroyed) return;
  const headers = buildForwardHeaders(request.headers, url.host);
  let aborted = false;
  let upstream: http.ClientRequest | undefined;
  let cancelDial: (() => void) | undefined;
  const cleanupAbortListeners = (): void => {
    response.removeListener('close', abortUpstreamIfPremature);
    response.removeListener('finish', cleanupAbortListeners);
    request.removeListener('error', abortUpstreamIfPremature);
    request.socket.removeListener('close', abortUpstreamIfPremature);
  };
  const abortUpstreamIfPremature = (): void => {
    cleanupAbortListeners();
    if (response.writableEnded) return;
    aborted = true;
    cancelDial?.();
    if (upstream && !upstream.destroyed) upstream.destroy();
  };
  response.once('close', abortUpstreamIfPremature);
  response.once('finish', cleanupAbortListeners);
  request.on('error', abortUpstreamIfPremature);
  request.socket.once('close', abortUpstreamIfPremature);

  cancelDial = dialWithFallback(
    targets,
    rt.dialContext(url.hostname, port, () => aborted || response.destroyed || request.socket.destroyed),
    {
      onConnected: (socket) => {
        if (aborted || rt.isClosed() || response.destroyed || request.socket.destroyed) {
          socket.destroy();
          return;
        }
        upstream = http.request({
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers,
          // No agent: the request uses the already-connected vetted socket.
          createConnection: () => socket,
        });
        upstream.setTimeout(rt.idleMs, () => upstream?.destroy());
        upstream.on('response', (answer) => {
          response.writeHead(answer.statusCode ?? BAD_GATEWAY, buildAnswerHeaders(answer.headers));
          answer.on('error', () => {
            if (!response.destroyed) response.destroy();
          });
          answer.pipe(response);
        });
        upstream.on('error', (error) => {
          cleanupAbortListeners();
          if (error instanceof GateError) rt.refuse(url.hostname, port, error.reason);
          if (!response.headersSent) {
            response.writeHead(BAD_GATEWAY, { [REFUSAL_HEADER]: dialFailureHeaderReason(error), 'content-length': '0', connection: 'close' });
            if (!response.destroyed) response.end();
          } else if (!response.destroyed) {
            response.destroy();
          }
        });
        request.pipe(upstream);
      },
      onFailed: (error) => {
        cleanupAbortListeners();
        if (!aborted && !rt.isClosed() && !response.destroyed && !response.headersSent) {
          response.writeHead(BAD_GATEWAY, { [REFUSAL_HEADER]: dialFailureHeaderReason(error), 'content-length': '0', connection: 'close' });
          response.end();
        } else if (!response.destroyed) {
          response.destroy();
        }
      },
    }
  );
}

function handleProxyRequest(rt: GateRuntime, request: http.IncomingMessage, response: http.ServerResponse): void {
  const deny = (host: string, port: number, reason: GateRefusalReason): void => {
    rt.refuse(host || '(none)', port, reason);
    response.writeHead(reason === 'malformed' ? BAD_REQUEST : FORBIDDEN, { [REFUSAL_HEADER]: reason, 'content-length': '0', connection: 'close' });
    response.end();
  };
  let url: URL;
  try {
    url = new URL(request.url ?? '');
  } catch {
    deny('', 0, request.url?.startsWith('/') ? 'method' : 'malformed');
    return;
  }
  const port = url.port === '' ? HTTP_PORT : Number(url.port);
  if (url.protocol !== 'http:') {
    deny(url.hostname, port, 'scheme');
    return;
  }
  if (url.username !== '' || url.password !== '') {
    deny(url.hostname, port, 'malformed');
    return;
  }
  rt.vet(url.hostname, port).then(
    (targets) => relayRequest(rt, request, response, url, port, targets),
    (error: unknown) => deny(url.hostname, port, error instanceof GateError ? error.reason : 'unresolved')
  );
}

export async function startCaptureGate(options: CaptureGateOptions = {}): Promise<CaptureGate> {
  const lookup = options.lookup ?? ssrfSafeLookup;
  const permitPort = options.permitPort ?? defaultPermitPort;
  const dial = options.dial ?? defaultDial;
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const connectTimeoutMs =
    options.connectTimeoutMs !== undefined && Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
      ? options.connectTimeoutMs
      : CONNECT_TIMEOUT_MS;

  const refusals: GateRefusal[] = [];
  const passed: GateTarget[] = [];
  const open = new Set<net.Socket>();
  /** The browser's own connections to the gate, which the cap on connections counts (each tunnel also holds one upstream socket). */
  const clients = new Set<net.Socket>();
  let relayed = 0;
  let closed = false;

  const refuse = (host: string, port: number, reason: GateRefusalReason): void => {
    if (refusals.length < MAX_RECORDED_REFUSALS) refusals.push({ host, port, reason });
  };

  async function vet(host: string, port: number): Promise<GateTarget[]> {
    if (!Number.isInteger(port) || port < 1 || port > MAX_PORT || !permitPort(port)) throw new GateError('port');
    if (clients.size > maxConnections || relayed > maxBytes) throw new GateError('limit');
    const addresses = await lookupAll(lookup, bareHost(host));
    return uniqueTargets(addresses, port);
  }

  function track(socket: net.Socket): void {
    open.add(socket);
    socket.setTimeout(idleMs, () => socket.destroy());
    socket.on('data', (chunk: Buffer) => {
      relayed += chunk.length;
      if (relayed > maxBytes) {
        refuse('(relay)', 0, 'limit');
        for (const live of open) live.destroy();
      }
    });
    socket.once('close', () => open.delete(socket));
  }

  const runtime: GateRuntime = {
    idleMs,
    isClosed: () => closed,
    refuse,
    vet,
    track,
    dialContext: (host, port, isAborted) => ({
      host,
      port,
      connectTimeoutMs,
      idleMs,
      dial,
      track,
      recordPassed: (target) => passed.push(target),
      recordRefusal: refuse,
      isStopped: () => closed || isAborted(),
    }),
  };

  const server = http.createServer();
  server.on('connection', (socket: net.Socket) => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
  });
  server.on('connect', (request, clientSocket: net.Socket, head: Buffer) => handleConnect(runtime, request, clientSocket, head));
  server.on('request', (request, response) => handleProxyRequest(runtime, request, response));

  server.on('upgrade', (_request, socket: net.Socket) => {
    refuse('(upgrade)', 0, 'method');
    socket.resume();
    socket.end(`HTTP/1.1 ${FORBIDDEN} Refused\r\n${REFUSAL_HEADER}: method\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  server.on('clientError', (_error, socket) => {
    refuse('(none)', 0, 'malformed');
    socket.destroy();
  });

  const bound = await listenGateServer(server, options.socketPath);
  if (options.unref) server.unref();

  return {
    port: bound.port,
    ...(bound.socketPath !== undefined ? { socketPath: bound.socketPath } : {}),
    refusals,
    passed,
    bytes: () => relayed,
    async close() {
      closed = true;
      for (const socket of open) socket.destroy();
      for (const client of clients) client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (bound.socketPath !== undefined) {
        try {
          fs.rmSync(bound.socketPath, { force: true });
        } catch { /* Best-effort temporary file/directory cleanup. */ }
      }
    },
  };
}

function prepareUnixSocketPath(socketPath: string): string {
  if (typeof socketPath !== 'string' || socketPath.length === 0 || socketPath.includes('\0') || !path.isAbsolute(socketPath)) {
    throw new Error(`Invalid capture gate socket path: ${JSON.stringify(socketPath)}`);
  }
  const resolved = path.resolve(socketPath);
  if (Buffer.byteLength(resolved, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(`Capture gate socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes.`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`Refusing non-socket path for capture gate: ${resolved}`);
  }
  fs.unlinkSync(resolved);
  return resolved;
}

async function listenGateServer(
  server: http.Server,
  socketPath?: string
): Promise<{ port: number; socketPath?: string }> {
  const resolvedSocketPath = socketPath !== undefined ? prepareUnixSocketPath(socketPath) : undefined;
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    const onListening = (): void => {
      server.removeListener('error', onError);
      if (resolvedSocketPath !== undefined) {
        try {
          fs.chmodSync(resolvedSocketPath, UNIX_SOCKET_MODE);
        } catch (error) {
          server.close();
          try {
            fs.rmSync(resolvedSocketPath, { force: true });
          } catch { /* Best-effort temporary file/directory cleanup. */ }
          reject(error);
          return;
        }
        resolve({ port: 0, socketPath: resolvedSocketPath });
        return;
      }
      resolve({ port: (server.address() as net.AddressInfo).port });
    };
    if (resolvedSocketPath !== undefined) server.listen(resolvedSocketPath, onListening);
    else server.listen({ host: '127.0.0.1', port: 0 }, onListening);
  });
}
