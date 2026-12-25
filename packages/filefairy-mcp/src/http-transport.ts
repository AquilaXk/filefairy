import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  createMcpServer,
  redactMcpText,
  type JsonRpcResponse,
  type McpServer,
  type McpServerConfig,
} from './index';

export const HTTP_DEFAULT_HOST = '127.0.0.1';
export const HTTP_DEFAULT_PORT = 3001;
export const HTTP_DEFAULT_PATH = '/mcp';
export const HTTP_DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 1_000;
const JSON_RPC_PARSE_ERROR = -32700;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK_HOSTNAMES = /* @__PURE__ */ new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const ALLOW_METHODS_HEADER = 'POST, DELETE, OPTIONS';
const ALLOW_HEADERS_HEADER =
  'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version';
const EXPOSE_HEADERS_HEADER = 'Mcp-Session-Id, MCP-Protocol-Version';

export interface InternalStreamableHttpConfig extends McpServerConfig {
  host?: string;
  port?: number;
  path?: string;
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  sessionTtlMs?: number;
  maxSessions?: number;
}

export interface InternalStreamableHttpHandle {
  server: http.Server;
  host: string;
  port: number;
  path: string;
  url: string;
  close(): Promise<void>;
  activeSessionCount(): number;
}

interface SessionState {
  id: string;
  protocolVersion: string;
  createdAt: number;
  lastSeenAt: number;
}

interface ParsedAccept {
  json: boolean;
  sse: boolean;
}

interface TransportRuntime {
  baseConfig: McpServerConfig;
  defaultServer: McpServer;
  endpointPath: string;
  allowedOrigins: ReadonlySet<string>;
  maxBodyBytes: number;
  sessionTtlMs: number;
  maxSessions: number;
  sessions: Map<string, SessionState>;
}

class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Normalizes and validates one HTTP(S) origin string (`scheme://host[:port]`). */
export function normalizeAllowedOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Allowed origin must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid origin "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Origin must use http or https (got "${trimmed}")`);
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Origin must not include credentials, path, query, or fragment (got "${trimmed}")`);
  }
  return parsed.origin;
}

function buildAllowedOriginsSet(origins: readonly string[] | undefined): Set<string> {
  const set = new Set<string>();
  if (!origins) return set;
  for (const entry of origins) {
    set.add(normalizeAllowedOrigin(entry));
  }
  return set;
}

function normalizeEndpointPath(rawPath: string | undefined): string {
  const trimmed = (rawPath ?? HTTP_DEFAULT_PATH).trim();
  if (!trimmed) return HTTP_DEFAULT_PATH;
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : withLeadingSlash;
}

function firstHeader(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function validateOriginHeader(
  rawOrigin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): { ok: true; corsOrigin?: string } | { ok: false } {
  if (rawOrigin === undefined) {
    return { ok: true };
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === 'null') {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false };
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
    return { ok: false };
  }
  const normalized = parsed.origin;
  const hostname = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(hostname) || allowedOrigins.has(normalized)) {
    return { ok: true, corsOrigin: normalized };
  }
  return { ok: false };
}

function parseAcceptHeader(rawAccept: string | undefined): ParsedAccept {
  if (!rawAccept) return { json: false, sse: false };
  let json = false;
  let sse = false;
  for (const part of rawAccept.split(',')) {
    const mediaType = part.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json') json = true;
    else if (mediaType === 'text/event-stream') sse = true;
  }
  return { json, sse };
}

function isJsonContentType(rawContentType: string | undefined): boolean {
  if (!rawContentType) return false;
  const mediaType = rawContentType.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

function extractRequestApiKey(headers: http.IncomingHttpHeaders): string | undefined {
  const auth = firstHeader(headers, 'authorization')?.trim();
  if (auth) {
    const match = /^bearer\s+(.+)$/i.exec(auth);
    if (match) {
      const token = match[1]?.trim();
      if (token) return token;
    }
  }
  const xApiKey = firstHeader(headers, 'x-api-key')?.trim();
  return xApiKey || undefined;
}

function isSupportedProtocolVersion(version: string): boolean {
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

function applyCorsHeaders(res: http.ServerResponse, corsOrigin: string | undefined): void {
  if (!corsOrigin) return;
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS_HEADER);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendSse(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = `event: message\ndata: ${JSON.stringify(body)}\n\n`;
  res.writeHead(status, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readBoundedBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const contentLengthHeader = firstHeader(req.headers, 'content-length')?.trim();
  if (contentLengthHeader !== undefined && /^\d+$/.test(contentLengthHeader)) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (declaredLength > maxBodyBytes) {
      req.resume();
      throw new PayloadTooLargeError(maxBodyBytes);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBodyBytes) {
        req.pause();
        req.resume();
        fail(new PayloadTooLargeError(maxBodyBytes));
        return;
      }
      chunks.push(buf);
    });
    req.on('error', (err) => fail(err));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });
  });
}

function pruneExpiredSessions(runtime: TransportRuntime, now: number): void {
  for (const [id, session] of runtime.sessions) {
    if (now - session.lastSeenAt > runtime.sessionTtlMs) {
      runtime.sessions.delete(id);
    }
  }
}

function registerSession(runtime: TransportRuntime, protocolVersion: string): SessionState {
  const now = Date.now();
  pruneExpiredSessions(runtime, now);
  while (runtime.sessions.size >= runtime.maxSessions) {
    const oldestKey = runtime.sessions.keys().next().value;
    if (oldestKey === undefined) break;
    runtime.sessions.delete(oldestKey);
  }
  const session: SessionState = {
    id: crypto.randomUUID(),
    protocolVersion,
    createdAt: now,
    lastSeenAt: now,
  };
  runtime.sessions.set(session.id, session);
  return session;
}

function lookupSession(
  runtime: TransportRuntime,
  rawSessionId: string | undefined,
): { status: 'missing' } | { status: 'malformed' } | { status: 'not_found' } | { status: 'ok'; session: SessionState } {
  if (rawSessionId === undefined || rawSessionId.trim() === '') {
    return { status: 'missing' };
  }
  const trimmed = rawSessionId.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    return { status: 'malformed' };
  }
  const now = Date.now();
  pruneExpiredSessions(runtime, now);
  const existing = runtime.sessions.get(trimmed);
  if (!existing) {
    return { status: 'not_found' };
  }
  existing.lastSeenAt = now;
  return { status: 'ok', session: existing };
}

function isInitializePayload(message: unknown): boolean {
  return (
    isRecord(message) &&
    message.jsonrpc === '2.0' &&
    message.method === 'initialize' &&
    Object.prototype.hasOwnProperty.call(message, 'id')
  );
}

function batchContainsInitialize(message: unknown): boolean {
  return Array.isArray(message) && message.some((entry) => isRecord(entry) && entry.method === 'initialize');
}

function extractNegotiatedProtocolVersion(response: JsonRpcResponse | JsonRpcResponse[] | null): string {
  if (response !== null && !Array.isArray(response) && isRecord(response.result)) {
    const version = response.result.protocolVersion;
    if (typeof version === 'string' && isSupportedProtocolVersion(version)) {
      return version;
    }
  }
  return LATEST_PROTOCOL_VERSION;
}

function resolveServerForRequest(runtime: TransportRuntime, requestApiKey: string | undefined): McpServer {
  if (requestApiKey === undefined || requestApiKey === runtime.baseConfig.apiKey) {
    return runtime.defaultServer;
  }
  return createMcpServer({
    ...runtime.baseConfig,
    apiKey: requestApiKey,
  });
}

function handleDeleteRequest(
  runtime: TransportRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const result = lookupSession(runtime, firstHeader(req.headers, 'mcp-session-id'));
  if (result.status === 'missing') {
    sendJson(res, 400, { error: 'Missing Mcp-Session-Id header' });
    return;
  }
  if (result.status === 'malformed') {
    sendJson(res, 400, { error: 'Invalid Mcp-Session-Id header' });
    return;
  }
  if (result.status === 'not_found') {
    sendJson(res, 404, { error: 'Unknown or expired MCP session' });
    return;
  }
  runtime.sessions.delete(result.session.id);
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

function validatePostHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): { accept: ParsedAccept; headerProtocolVersion?: string } | null {
  const accept = parseAcceptHeader(firstHeader(req.headers, 'accept'));
  if (!accept.json && !accept.sse) {
    sendJson(res, 406, {
      error: 'Not Acceptable: Accept header must include application/json or text/event-stream',
    });
    return null;
  }
  if (!isJsonContentType(firstHeader(req.headers, 'content-type'))) {
    sendJson(res, 415, {
      error: 'Unsupported Media Type: Content-Type must be application/json',
    });
    return null;
  }
  const headerProtocolVersion = firstHeader(req.headers, 'mcp-protocol-version')?.trim();
  if (headerProtocolVersion && !isSupportedProtocolVersion(headerProtocolVersion)) {
    sendJson(res, 400, {
      error: `Unsupported MCP-Protocol-Version "${headerProtocolVersion}"`,
    });
    return null;
  }
  return { accept, headerProtocolVersion: headerProtocolVersion || undefined };
}

async function handlePostRequest(
  runtime: TransportRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const validated = validatePostHeaders(req, res);
  if (!validated) return;

  let bodyBytes: Buffer;
  try {
    bodyBytes = await readBoundedBody(req, runtime.maxBodyBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message }, { Connection: 'close' });
      return;
    }
    throw err;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyBytes.toString('utf8'));
  } catch {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: JSON_RPC_PARSE_ERROR, message: 'Parse error' },
    });
    return;
  }

  if (batchContainsInitialize(payload)) {
    sendJson(res, 400, { error: 'initialize request must not be sent inside a JSON-RPC batch' });
    return;
  }

  const rawSessionId = firstHeader(req.headers, 'mcp-session-id');
  const requestApiKey = extractRequestApiKey(req.headers);
  const server = resolveServerForRequest(runtime, requestApiKey);

  if (isInitializePayload(payload)) {
    if (rawSessionId !== undefined && rawSessionId.trim() !== '') {
      sendJson(res, 400, { error: 'initialize request must not include Mcp-Session-Id' });
      return;
    }
    const response = await server.handleMessage(payload);
    const hasError = response !== null && !Array.isArray(response) && response.error !== undefined;
    const responseHeaders: Record<string, string> = {};
    if (!hasError) {
      const protocolVersion = extractNegotiatedProtocolVersion(response);
      const session = registerSession(runtime, protocolVersion);
      responseHeaders['Mcp-Session-Id'] = session.id;
      responseHeaders['MCP-Protocol-Version'] = session.protocolVersion;
    }
    if (validated.accept.json) sendJson(res, 200, response, responseHeaders);
    else sendSse(res, 200, response, responseHeaders);
    return;
  }

  const sessionLookup = lookupSession(runtime, rawSessionId);
  if (sessionLookup.status === 'missing') {
    sendJson(res, 400, { error: 'Missing Mcp-Session-Id header' });
    return;
  }
  if (sessionLookup.status === 'malformed') {
    sendJson(res, 400, { error: 'Invalid Mcp-Session-Id header' });
    return;
  }
  if (sessionLookup.status === 'not_found') {
    sendJson(res, 404, { error: 'Unknown or expired MCP session' });
    return;
  }

  const response = await server.handleMessage(payload);
  const responseHeaders: Record<string, string> = {
    'Mcp-Session-Id': sessionLookup.session.id,
    'MCP-Protocol-Version': validated.headerProtocolVersion ?? sessionLookup.session.protocolVersion,
  };

  if (response === null) {
    res.writeHead(202, { 'Cache-Control': 'no-store', ...responseHeaders });
    res.end();
    return;
  }

  if (validated.accept.json) sendJson(res, 200, response, responseHeaders);
  else sendSse(res, 200, response, responseHeaders);
}

function createRuntime(config: InternalStreamableHttpConfig): TransportRuntime {
  const maxBodyBytes = config.maxBodyBytes ?? HTTP_DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error(`Invalid maxBodyBytes: ${String(maxBodyBytes)}`);
  }
  const sessionTtlMs = config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!Number.isInteger(sessionTtlMs) || sessionTtlMs <= 0) {
    throw new Error(`Invalid sessionTtlMs: ${String(sessionTtlMs)}`);
  }
  const maxSessions = config.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isInteger(maxSessions) || maxSessions <= 0) {
    throw new Error(`Invalid maxSessions: ${String(maxSessions)}`);
  }
  const baseConfig: McpServerConfig = {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    fetch: config.fetch,
    timeoutMs: config.timeoutMs,
  };
  return {
    baseConfig,
    defaultServer: createMcpServer(baseConfig),
    endpointPath: normalizeEndpointPath(config.path),
    allowedOrigins: buildAllowedOriginsSet(config.allowedOrigins),
    maxBodyBytes,
    sessionTtlMs,
    maxSessions,
    sessions: new Map(),
  };
}

function buildRequestListener(runtime: TransportRuntime): http.RequestListener {
  return (req, res) => {
    void (async () => {
      const requestApiKey = extractRequestApiKey(req.headers);
      try {
        const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
        if (parsedUrl.pathname !== runtime.endpointPath) {
          sendJson(res, 404, { error: 'Not Found' });
          return;
        }

        const originCheck = validateOriginHeader(firstHeader(req.headers, 'origin'), runtime.allowedOrigins);
        if (!originCheck.ok) {
          sendJson(res, 403, { error: 'Forbidden origin' });
          return;
        }
        applyCorsHeaders(res, originCheck.corsOrigin);

        const method = (req.method ?? 'GET').toUpperCase();
        if (method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': ALLOW_METHODS_HEADER,
            'Access-Control-Allow-Headers': ALLOW_HEADERS_HEADER,
            'Access-Control-Max-Age': '600',
          });
          res.end();
          return;
        }

        if (method === 'GET') {
          sendJson(
            res,
            405,
            { error: 'Method Not Allowed: standalone SSE stream is not offered; send JSON-RPC via POST /mcp' },
            { Allow: ALLOW_METHODS_HEADER },
          );
          return;
        }

        if (method === 'DELETE') {
          handleDeleteRequest(runtime, req, res);
          return;
        }

        if (method === 'POST') {
          await handlePostRequest(runtime, req, res);
          return;
        }

        sendJson(res, 405, { error: `Method Not Allowed: ${method}` }, { Allow: ALLOW_METHODS_HEADER });
      } catch (err) {
        if (!res.headersSent) {
          const message = err instanceof Error ? err.message : String(err);
          const safeMessage = redactMcpText(message, [runtime.baseConfig.apiKey, requestApiKey]);
          sendJson(res, 500, { error: safeMessage });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  };
}

/** Creates a Node `http.RequestListener` implementing MCP Streamable HTTP (`POST`/`DELETE` `/mcp`). */
export function createStreamableHttpHandlerImpl(config: InternalStreamableHttpConfig = {}): http.RequestListener {
  const runtime = createRuntime(config);
  return buildRequestListener(runtime);
}

/** Starts a Streamable HTTP MCP server on the configured loopback or explicit host/port. */
export async function serveStreamableHttpImpl(
  config: InternalStreamableHttpConfig = {},
): Promise<InternalStreamableHttpHandle> {
  const host = (config.host ?? HTTP_DEFAULT_HOST).trim();
  if (!host) {
    throw new Error('HTTP host must not be empty');
  }
  const port = config.port ?? HTTP_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid HTTP port: ${String(port)}`);
  }

  const runtime = createRuntime(config);
  const server = http.createServer(buildRequestListener(runtime));
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address() as AddressInfo;
  const boundHost = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
  const url = `http://${boundHost}:${addr.port}${runtime.endpointPath}`;

  return {
    server,
    host: addr.address,
    port: addr.port,
    path: runtime.endpointPath,
    url,
    activeSessionCount: () => {
      pruneExpiredSessions(runtime, Date.now());
      return runtime.sessions.size;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        runtime.sessions.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
