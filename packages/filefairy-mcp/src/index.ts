import fs from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  HTTP_DEFAULT_HOST,
  HTTP_DEFAULT_MAX_BODY_BYTES,
  HTTP_DEFAULT_PATH,
  HTTP_DEFAULT_PORT,
  createStreamableHttpHandlerImpl,
  normalizeAllowedOrigin,
  serveStreamableHttpImpl,
} from './http-transport';

export const MCP_SERVER_NAME = 'filefairy-mcp';
export const MCP_SERVER_VERSION: string = '1.0.0';
export const DEFAULT_BASE_URL = 'https://convert.aquilaxk.site';
export const DEFAULT_HTTP_HOST = HTTP_DEFAULT_HOST;
export const DEFAULT_HTTP_PORT = HTTP_DEFAULT_PORT;
export const DEFAULT_HTTP_PATH = HTTP_DEFAULT_PATH;
export const DEFAULT_HTTP_MAX_BODY_BYTES = HTTP_DEFAULT_MAX_BODY_BYTES;
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const DEFAULT_TIMEOUT_MS = 30_000;
const CONVERT_DEFAULT_TIMEOUT_MS = 95_000;
const DEFAULT_MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_INLINE_DOWNLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 30;
const MAX_WAIT_TIMEOUT_SECONDS = 300;
const MAX_LIST_LIMIT = 1_000;
const MAX_ERROR_BODY_CHARS = 500;
const MAX_SECRET_SCAN_DEPTH = 16;
const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpResourceContent {
  type: 'resource';
  resource: {
    uri: string;
    mimeType?: string;
    blob?: string;
    text?: string;
  };
}

export type McpContent = McpTextContent | McpResourceContent;

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerConfig {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxUploadBytes?: number;
  maxInlineDownloadBytes?: number;
  maxStdioLineBytes?: number;
}

export interface McpServer {
  getTools(): McpToolDefinition[];
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
  handleMessage(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
}

export type McpTransportMode = 'stdio' | 'http';

export interface StreamableHttpConfig extends McpServerConfig {
  host?: string;
  port?: number;
  path?: string;
  allowedOrigins?: readonly string[];
  maxBodyBytes?: number;
  sessionTtlMs?: number;
  maxSessions?: number;
}

export interface StreamableHttpHandle {
  server: http.Server;
  host: string;
  port: number;
  path: string;
  url: string;
  close(): Promise<void>;
  activeSessionCount(): number;
}

export interface StdioIo {
  stdin?: Readable;
  stdout?: Writable;
}

export interface CliIo extends StdioIo {
  stderr?: Writable;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  onListening?: (info: { host: string; port: number; path: string; url: string }) => void;
}

export interface ParsedCliArgs {
  help: boolean;
  version: boolean;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  transport?: McpTransportMode;
  host?: string;
  port?: number;
  allowedOrigins?: string[];
}

interface ServerContext {
  apiKey: string | undefined;
  baseUrl: string;
  baseOrigin: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  convertTimeoutMs: number;
  maxUploadBytes: number;
  maxInlineDownloadBytes: number;
  maxStdioLineBytes: number;
}

interface ApiRequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: RequestInit['body'];
  headers?: Record<string, string>;
  timeoutMs?: number;
}

interface DownloadResult {
  bytes: Uint8Array;
  contentType: string;
  url: URL;
}

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'list_formats',
    description:
      'Lists supported file formats, categories, and conversion engines. Optionally filter by category, source format, target format, or engine.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category identifier to filter formats.' },
        source: { type: 'string', description: 'Source format identifier.' },
        target: { type: 'string', description: 'Target format identifier.' },
        engine: { type: 'string', description: 'Engine identifier to filter compatible pairs.' },
      },
    },
  },
  {
    name: 'convert_file',
    description:
      'Converts a local file through the synchronous conversion endpoint. Returns conversion metadata, or a queued job when the API accepts the request asynchronously. Optionally saves the result to outputPath.',
    inputSchema: {
      type: 'object',
      required: ['filePath'],
      properties: {
        filePath: { type: 'string', description: 'Path to the local input file.' },
        targetFormat: { type: 'string', description: 'Target format extension.' },
        presetId: { type: 'string', description: 'Saved preset identifier.' },
        sourceFormat: { type: 'string', description: 'Source format extension.' },
        options: { type: 'object', description: 'Conversion options object.' },
        webhookUrl: { type: 'string', description: 'Webhook destination URL for async fallback.' },
        webhookSecret: { type: 'string', description: 'Webhook signing secret.' },
        respondAsync: { type: 'boolean', description: 'Ask the API to queue the conversion as a job.' },
        idempotencyKey: { type: 'string', description: 'Idempotency-Key header value.' },
        outputPath: { type: 'string', description: 'Local path to save the converted result.' },
      },
    },
  },
  {
    name: 'create_job',
    description:
      'Uploads a local file or submits a remote source or task pipeline to create an asynchronous conversion job. Returns the job identifier and status URL.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to the local input file.' },
        storageKey: { type: 'string', description: 'Storage key for a pre-uploaded input file.' },
        uploadId: { type: 'string', description: 'Upload identifier for a pre-uploaded input file.' },
        targetFormat: { type: 'string', description: 'Target format extension.' },
        presetId: { type: 'string', description: 'Saved preset identifier.' },
        sourceFormat: { type: 'string', description: 'Source format extension.' },
        options: { type: 'object', description: 'Conversion options object.' },
        tasks: {
          oneOf: [{ type: 'object' }, { type: 'array' }],
          description: 'Pipeline task array or named-task map.',
        },
        graph: { type: 'object', description: 'Processing graph specification.' },
        export: { type: 'object', description: 'Export destination specification for a tasks preset.' },
        webhookUrl: { type: 'string', description: 'Webhook destination URL for job events.' },
        webhookSecret: { type: 'string', description: 'Webhook signing secret.' },
        tag: { type: 'string', description: 'Caller-defined tag for correlation.' },
        idempotencyKey: { type: 'string', description: 'Idempotency-Key header value.' },
      },
    },
  },
  {
    name: 'get_job',
    description: 'Fetches the current status, progress, and result metadata of a conversion job.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job identifier.' },
      },
    },
  },
  {
    name: 'wait_for_job',
    description:
      'Long-polls a conversion job until it reaches a terminal state (completed, failed, or cancelled) or the timeout elapses.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job identifier.' },
        timeoutSeconds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_WAIT_TIMEOUT_SECONDS,
          description: 'Maximum time to wait in seconds (default 30).',
        },
      },
    },
  },
  {
    name: 'list_jobs',
    description: 'Lists conversion jobs owned by the authenticated account, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Job status filter.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, description: 'Maximum jobs to return.' },
        tag: { type: 'string', description: 'Caller-defined tag filter.' },
        cursor: { type: 'string', description: 'Pagination cursor.' },
      },
    },
  },
  {
    name: 'cancel_job',
    description: 'Cancels an active job or deletes a completed, failed, or cancelled job record.',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: 'Job identifier.' },
      },
    },
  },
  {
    name: 'download_result',
    description:
      'Downloads a finished conversion result by jobId or downloadUrl. Writes the bytes to outputPath when given; otherwise returns them as an embedded base64 resource.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Completed job identifier.' },
        downloadUrl: { type: 'string', description: 'Result download URL from a job or conversion response.' },
        outputPath: { type: 'string', description: 'Local path to save the downloaded result.' },
      },
    },
  },
];

const TOOL_NAMES = /* @__PURE__ */ new Set(TOOL_DEFINITIONS.map((tool) => tool.name));
const SECRET_FIELD_NAMES = /* @__PURE__ */ new Set([
  'password',
  'userpassword',
  'ownerpassword',
  'secret',
  'apikey',
  'webhooksecret',
  'token',
]);
const JSON_SECRET_CONTAINER_KEYS = /* @__PURE__ */ new Set(['options', 'tasks', 'graph', 'export']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePositiveLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return Math.floor(value);
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  const value = (rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid base URL "${value}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Base URL must use http or https (got ${parsed.protocol})`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function createContext(config: McpServerConfig): ServerContext {
  const apiKey = typeof config.apiKey === 'string' && config.apiKey.trim() ? config.apiKey.trim() : undefined;
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const timeoutMs = resolvePositiveLimit(config.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
  const convertTimeoutMs =
    config.timeoutMs !== undefined ? timeoutMs : CONVERT_DEFAULT_TIMEOUT_MS;
  return {
    apiKey,
    baseUrl,
    baseOrigin: new URL(baseUrl).origin,
    fetchImpl: config.fetch ?? fetch,
    timeoutMs,
    convertTimeoutMs,
    maxUploadBytes: resolvePositiveLimit(config.maxUploadBytes, DEFAULT_MAX_UPLOAD_BYTES, 'maxUploadBytes'),
    maxInlineDownloadBytes: resolvePositiveLimit(
      config.maxInlineDownloadBytes,
      DEFAULT_MAX_INLINE_DOWNLOAD_BYTES,
      'maxInlineDownloadBytes',
    ),
    maxStdioLineBytes: resolvePositiveLimit(
      config.maxStdioLineBytes,
      DEFAULT_MAX_STDIO_LINE_BYTES,
      'maxStdioLineBytes',
    ),
  };
}

/** Strips API keys and signing secrets before any server output or error reaches the client. */
export function redactMcpText(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.replaceAll(secret, '***');
    }
  }
  return out;
}

function collectSecretsFromValue(
  value: unknown,
  out: Set<string>,
  seen: WeakSet<object>,
  depth: number,
): void {
  if (depth > MAX_SECRET_SCAN_DEPTH || value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSecretsFromValue(item, out, seen, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase();
    if (typeof entry === 'string' && entry.length > 0) {
      if (SECRET_FIELD_NAMES.has(normalizedKey)) {
        out.add(entry);
      } else if (JSON_SECRET_CONTAINER_KEYS.has(normalizedKey)) {
        try {
          collectSecretsFromValue(JSON.parse(entry) as unknown, out, seen, depth + 1);
        } catch {
          // Ignore invalid JSON strings during secret scanning.
        }
      }
    } else if (typeof entry === 'object' && entry !== null) {
      collectSecretsFromValue(entry, out, seen, depth + 1);
    }
  }
}

function collectSecrets(ctx: ServerContext, args: Record<string, unknown> = {}): string[] {
  const secrets = new Set<string>();
  if (typeof ctx.apiKey === 'string' && ctx.apiKey.length > 0) secrets.add(ctx.apiKey);
  collectSecretsFromValue(args, secrets, new WeakSet<object>(), 0);
  return [...secrets].sort((left, right) => right.length - left.length);
}

function requireApiKey(ctx: ServerContext): string {
  if (!ctx.apiKey) {
    throw new Error('Authentication required: set FILEFAIRY_API_KEY or pass --api-key <key>');
  }
  return ctx.apiKey;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined) throw new Error(`${key} is required`);
  return value;
}

function optionalInteger(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

function serializeJsonField(
  args: Record<string, unknown>,
  key: string,
  options: { allowArray?: boolean } = {},
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${key} must be valid JSON`);
    }
    if (!isRecord(parsed) && !(options.allowArray === true && Array.isArray(parsed))) {
      throw new Error(`${key} must be a JSON object${options.allowArray === true ? ' or array' : ''}`);
    }
    return JSON.stringify(parsed);
  }
  if (isRecord(value) || (options.allowArray === true && Array.isArray(value))) {
    return JSON.stringify(value);
  }
  throw new Error(`${key} must be a JSON object${options.allowArray === true ? ' or array' : ''}`);
}

function buildUrl(ctx: ServerContext, pathname: string, query?: Record<string, string | number | undefined>): URL {
  const relativePath = pathname.replace(/^\/+/, '');
  const url = new URL(relativePath, `${ctx.baseUrl}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
  }
  return url;
}

async function readApiError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (!text) return `FileFairy API error (${response.status}): ${response.statusText || 'request failed'}`;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) {
      const detail = parsed.detail ?? parsed.error ?? parsed.message ?? parsed.title;
      if (typeof detail === 'string' && detail.trim()) {
        return `FileFairy API error (${response.status}): ${detail.trim()}`;
      }
    }
  } catch {
    // Fall back to trimmed response text below.
  }
  return `FileFairy API error (${response.status}): ${text.slice(0, MAX_ERROR_BODY_CHARS)}`;
}

async function requestJson(
  ctx: ServerContext,
  method: string,
  pathname: string,
  options: ApiRequestOptions = {},
): Promise<unknown> {
  const apiKey = requireApiKey(ctx);
  const url = buildUrl(ctx, pathname, options.query);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    ...(options.headers ?? {}),
  };
  const response = await ctx.fetchImpl(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? ctx.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(await readApiError(response));
  }
  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`FileFairy API returned invalid JSON (${response.status})`);
  }
}

function appendOptionalFields(
  form: FormData,
  args: Record<string, unknown>,
  fields: readonly string[],
): void {
  for (const field of fields) {
    const value = optionalString(args, field);
    if (value !== undefined) form.append(field, value);
  }
}

async function readBoundedUploadFile(filePath: string, maxUploadBytes: number): Promise<Buffer> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new Error('filePath must point to a regular file');
  }
  if (stat.size > maxUploadBytes) {
    throw new Error(
      `Input file exceeds maximum upload size of ${maxUploadBytes} bytes (got ${stat.size} bytes)`,
    );
  }
  const bytes = await fs.readFile(filePath);
  if (bytes.byteLength > maxUploadBytes) {
    throw new Error(
      `Input file exceeds maximum upload size of ${maxUploadBytes} bytes (got ${bytes.byteLength} bytes)`,
    );
  }
  return bytes;
}

async function buildUploadForm(ctx: ServerContext, args: Record<string, unknown>): Promise<FormData> {
  const form = new FormData();
  const filePath = optionalString(args, 'filePath') ?? optionalString(args, 'path');
  if (filePath !== undefined) {
    const bytes = await readBoundedUploadFile(filePath, ctx.maxUploadBytes);
    form.append('file', new Blob([new Uint8Array(bytes)]), path.basename(filePath));
  }
  appendOptionalFields(form, args, [
    'targetFormat',
    'presetId',
    'sourceFormat',
    'storageKey',
    'uploadId',
    'webhookUrl',
    'webhookSecret',
    'tag',
  ]);
  const optionsText = serializeJsonField(args, 'options');
  if (optionsText !== undefined) form.append('options', optionsText);
  const exportText = serializeJsonField(args, 'export');
  if (exportText !== undefined) form.append('export', exportText);
  const tasksText = serializeJsonField(args, 'tasks', { allowArray: true });
  if (tasksText !== undefined) form.append('tasks', tasksText);
  const graphText = serializeJsonField(args, 'graph');
  if (graphText !== undefined) form.append('graph', graphText);
  return form;
}

function hasUploadSource(args: Record<string, unknown>): boolean {
  for (const key of ['filePath', 'path', 'storageKey', 'uploadId', 'tasks', 'graph']) {
    const value = args[key];
    if (typeof value === 'string' ? value.trim().length > 0 : value !== undefined && value !== null) return true;
  }
  return false;
}

function buildIdempotencyHeaders(args: Record<string, unknown>): Record<string, string> {
  const idempotencyKey = optionalString(args, 'idempotencyKey');
  return idempotencyKey !== undefined ? { 'Idempotency-Key': idempotencyKey } : {};
}

async function saveBytes(outputPath: string, bytes: Uint8Array): Promise<string> {
  const resolved = path.resolve(outputPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, bytes);
  return resolved;
}

function decodeDataUri(dataUri: string): Uint8Array {
  const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUri);
  if (!match) throw new Error('Invalid data URI in conversion response');
  const payload = match[3] ?? '';
  if (match[2] === ';base64') return new Uint8Array(Buffer.from(payload, 'base64'));
  return new Uint8Array(Buffer.from(decodeURIComponent(payload), 'utf8'));
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number | undefined,
  limitErrorMessage: string,
): Promise<Uint8Array> {
  if (maxBytes !== undefined) {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new Error(limitErrorMessage);
      }
    }
  }
  if (maxBytes === undefined || response.body === null || typeof response.body.getReader !== 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
      throw new Error(limitErrorMessage);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(limitErrorMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function downloadBytes(
  ctx: ServerContext,
  downloadUrl: string,
  timeoutMs: number,
  maxBytes?: number,
  limitErrorMessage?: string,
): Promise<DownloadResult> {
  requireApiKey(ctx);
  let url: URL;
  try {
    url = new URL(downloadUrl, `${ctx.baseUrl}/`);
  } catch {
    throw new Error(`Invalid downloadUrl "${downloadUrl}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`downloadUrl must use http or https (got ${url.protocol})`);
  }
  const headers: Record<string, string> = url.origin === ctx.baseOrigin ? { Authorization: `Bearer ${requireApiKey(ctx)}` } : {};
  const response = await ctx.fetchImpl(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(await readApiError(response));
  }
  const bytes = await readBoundedResponseBytes(
    response,
    maxBytes,
    limitErrorMessage ?? `Downloaded result exceeds maximum allowed size of ${maxBytes ?? 0} bytes`,
  );
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  return { bytes, contentType, url };
}

async function handleListFormats(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  const query = {
    category: optionalString(args, 'category'),
    source: optionalString(args, 'source'),
    target: optionalString(args, 'target'),
    engine: optionalString(args, 'engine'),
  };
  return requestJson(ctx, 'GET', '/api/formats', { query });
}

async function handleConvertFile(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  if (optionalString(args, 'filePath') === undefined && optionalString(args, 'path') === undefined) {
    throw new Error('filePath is required');
  }
  const form = await buildUploadForm(ctx, args);
  const respondAsync = optionalBoolean(args, 'respondAsync');
  const headers: Record<string, string> = {
    ...buildIdempotencyHeaders(args),
    ...(respondAsync === true ? { Prefer: 'respond-async' } : {}),
  };
  const data = await requestJson(ctx, 'POST', '/api/v1/convert', {
    body: form,
    headers,
    timeoutMs: ctx.convertTimeoutMs,
  });
  const outputPath = optionalString(args, 'outputPath');
  if (outputPath === undefined || !isRecord(data)) return data;

  if (typeof data.downloadUrl === 'string' && data.downloadUrl.length > 0) {
    const downloaded = await downloadBytes(ctx, data.downloadUrl, ctx.timeoutMs);
    const savedTo = await saveBytes(outputPath, downloaded.bytes);
    return { ...data, savedTo, bytes: downloaded.bytes.byteLength };
  }
  if (typeof data.dataUri === 'string' && data.dataUri.length > 0) {
    const bytes = decodeDataUri(data.dataUri);
    const savedTo = await saveBytes(outputPath, bytes);
    return { ...data, savedTo, bytes: bytes.byteLength };
  }
  return data;
}

async function handleCreateJob(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  if (!hasUploadSource(args)) {
    throw new Error('filePath is required (or provide storageKey, uploadId, tasks, or graph)');
  }
  const form = await buildUploadForm(ctx, args);
  return requestJson(ctx, 'POST', '/api/v1/jobs', {
    body: form,
    headers: buildIdempotencyHeaders(args),
  });
}

async function handleGetJob(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  const jobId = requireString(args, 'jobId');
  return requestJson(ctx, 'GET', `/api/v1/jobs/${encodeURIComponent(jobId)}`);
}

async function handleWaitForJob(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  const jobId = requireString(args, 'jobId');
  const timeoutSeconds =
    optionalInteger(args, 'timeoutSeconds', 1, MAX_WAIT_TIMEOUT_SECONDS) ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
  return requestJson(ctx, 'GET', `/api/v1/jobs/${encodeURIComponent(jobId)}/wait`, {
    query: { timeout: timeoutSeconds },
    timeoutMs: Math.max(ctx.timeoutMs, (timeoutSeconds + 10) * 1000),
  });
}

async function handleListJobs(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  return requestJson(ctx, 'GET', '/api/v1/jobs', {
    query: {
      status: optionalString(args, 'status'),
      limit: optionalInteger(args, 'limit', 1, MAX_LIST_LIMIT),
      tag: optionalString(args, 'tag'),
      cursor: optionalString(args, 'cursor'),
    },
  });
}

async function handleCancelJob(ctx: ServerContext, args: Record<string, unknown>): Promise<unknown> {
  const jobId = requireString(args, 'jobId');
  return requestJson(ctx, 'DELETE', `/api/v1/jobs/${encodeURIComponent(jobId)}`);
}

function extractDownloadUrl(job: unknown): string | undefined {
  if (!isRecord(job)) return undefined;
  if (typeof job.downloadUrl === 'string' && job.downloadUrl.length > 0) return job.downloadUrl;
  if (isRecord(job.result) && typeof job.result.downloadUrl === 'string' && job.result.downloadUrl.length > 0) {
    return job.result.downloadUrl;
  }
  return undefined;
}

async function handleDownloadResult(ctx: ServerContext, args: Record<string, unknown>): Promise<McpToolResult> {
  const jobId = optionalString(args, 'jobId');
  let downloadUrl = optionalString(args, 'downloadUrl');
  let filename: string | undefined;
  if (downloadUrl === undefined) {
    if (jobId === undefined) throw new Error('jobId or downloadUrl is required');
    const job = await requestJson(ctx, 'GET', `/api/v1/jobs/${encodeURIComponent(jobId)}`);
    downloadUrl = extractDownloadUrl(job);
    if (downloadUrl === undefined) {
      const status = isRecord(job) && typeof job.status === 'string' ? job.status : 'unknown';
      throw new Error(`Job ${jobId} has no downloadUrl (status: ${status})`);
    }
    if (isRecord(job) && isRecord(job.result) && typeof job.result.filename === 'string') {
      filename = job.result.filename;
    }
  }
  const outputPath = optionalString(args, 'outputPath');
  const inlineLimitMessage = `Downloaded result exceeds the inline base64 limit of ${ctx.maxInlineDownloadBytes} bytes; pass outputPath to save the file to disk.`;
  const downloaded = await downloadBytes(
    ctx,
    downloadUrl,
    ctx.timeoutMs,
    outputPath === undefined ? ctx.maxInlineDownloadBytes : undefined,
    inlineLimitMessage,
  );
  const metadata: Record<string, unknown> = {
    success: true,
    ...(jobId !== undefined ? { jobId } : {}),
    bytes: downloaded.bytes.byteLength,
    contentType: downloaded.contentType,
    ...(filename !== undefined ? { filename } : {}),
  };
  if (outputPath !== undefined) {
    const savedTo = await saveBytes(outputPath, downloaded.bytes);
    return toolJsonResult({ ...metadata, outputPath: savedTo });
  }
  const blob = Buffer.from(downloaded.bytes).toString('base64');
  return {
    content: [
      { type: 'text', text: JSON.stringify({ ...metadata, inline: true }, null, 2) },
      {
        type: 'resource',
        resource: {
          uri: downloaded.url.toString(),
          mimeType: downloaded.contentType,
          blob,
        },
      },
    ],
  };
}

async function dispatchTool(ctx: ServerContext, name: string, args: Record<string, unknown>): Promise<unknown | McpToolResult> {
  switch (name) {
    case 'list_formats':
      return handleListFormats(ctx, args);
    case 'convert_file':
      return handleConvertFile(ctx, args);
    case 'create_job':
      return handleCreateJob(ctx, args);
    case 'get_job':
      return handleGetJob(ctx, args);
    case 'wait_for_job':
      return handleWaitForJob(ctx, args);
    case 'list_jobs':
      return handleListJobs(ctx, args);
    case 'cancel_job':
      return handleCancelJob(ctx, args);
    case 'download_result':
      return handleDownloadResult(ctx, args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function isToolResult(value: unknown): value is McpToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

function toolJsonResult(value: unknown): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  };
}

async function callToolWithErrors(
  ctx: ServerContext,
  name: string,
  rawArgs: unknown,
): Promise<McpToolResult> {
  let args: Record<string, unknown> = {};
  try {
    if (rawArgs !== undefined && rawArgs !== null && !isRecord(rawArgs)) {
      throw new Error('Tool arguments must be a JSON object');
    }
    args = rawArgs ?? {};
    if (!TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name}`);
    const result = await dispatchTool(ctx, name, args);
    return isToolResult(result) ? result : toolJsonResult(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: redactMcpText(message, collectSecrets(ctx, args)) }],
      isError: true,
    };
  }
}

function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function responseIdOf(message: Record<string, unknown>): JsonRpcId {
  const raw = message.id;
  return typeof raw === 'string' || typeof raw === 'number' || raw === null ? raw : null;
}

function negotiateProtocolVersion(params: unknown): string {
  if (isRecord(params) && typeof params.protocolVersion === 'string') {
    const requested = params.protocolVersion;
    if ((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) return requested;
  }
  return LATEST_PROTOCOL_VERSION;
}

async function dispatchRpcMethod(
  ctx: ServerContext,
  method: string,
  params: unknown,
): Promise<{ result?: unknown; error?: JsonRpcErrorObject }> {
  switch (method) {
    case 'initialize':
      return {
        result: {
          protocolVersion: negotiateProtocolVersion(params),
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
          instructions:
            'Use list_formats to discover formats, create_job to start a conversion, get_job or wait_for_job to follow it, and download_result to retrieve the output.',
        },
      };
    case 'ping':
      return { result: {} };
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: TOOL_DEFINITIONS.map((tool) => ({ ...tool })) } };
    case 'tools/call': {
      if (!isRecord(params)) {
        return { error: { code: JSON_RPC_INVALID_PARAMS, message: 'tools/call params must be an object' } };
      }
      if (typeof params.name !== 'string' || params.name.trim() === '') {
        return { error: { code: JSON_RPC_INVALID_PARAMS, message: 'tools/call requires a tool name' } };
      }
      if (!TOOL_NAMES.has(params.name)) {
        return { error: { code: JSON_RPC_INVALID_PARAMS, message: `Unknown tool: ${params.name}` } };
      }
      const toolResult = await callToolWithErrors(ctx, params.name, params.arguments);
      return { result: toolResult };
    }
    default:
      return { error: { code: JSON_RPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` } };
  }
}

async function handleRpcMessage(
  ctx: ServerContext,
  message: unknown,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(message)) {
    if (message.length === 0) {
      return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request: empty batch');
    }
    const responses = await Promise.all(message.map((entry) => handleRpcMessage(ctx, entry)));
    const flat = responses.flatMap((response) => (response === null ? [] : Array.isArray(response) ? response : [response]));
    return flat.length > 0 ? flat : null;
  }
  if (!isRecord(message)) {
    return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = responseIdOf(message);
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method.length === 0) {
    return jsonRpcError(hasId ? id : null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
  }
  if (!hasId) return null;
  const outcome = await dispatchRpcMethod(ctx, message.method, message.params);
  if (outcome.error !== undefined) {
    return jsonRpcError(id, outcome.error.code, outcome.error.message, outcome.error.data);
  }
  return jsonRpcResult(id, outcome.result);
}

/** Creates an MCP server bound to one API key and endpoint configuration. */
export function createMcpServer(config: McpServerConfig = {}): McpServer {
  const ctx = createContext(config);
  return {
    getTools: () => TOOL_DEFINITIONS.map((tool) => ({ ...tool })),
    callTool: (name: string, args: Record<string, unknown> = {}) => callToolWithErrors(ctx, name, args),
    handleMessage: (message: unknown) => handleRpcMessage(ctx, message),
  };
}

/** Handles one JSON-RPC message with the given MCP server instance. */
export async function handleJsonRpcMessage(
  message: unknown,
  server: McpServer,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  return server.handleMessage(message);
}

/** Serves newline-delimited JSON-RPC over readable and writable stdio streams. */
export async function serveStdio(config: McpServerConfig = {}, io: StdioIo = {}): Promise<void> {
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  const ctx = createContext(config);
  const server = createMcpServer(config);
  const maxLineBytes = ctx.maxStdioLineBytes;
  let buffer = '';
  let oversizedLine = false;
  let chain: Promise<void> = Promise.resolve();

  const writeResponse = (response: JsonRpcResponse | JsonRpcResponse[]): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };

  const enqueueTask = (task: () => Promise<void> | void): void => {
    chain = chain.then(task).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        writeResponse(
          jsonRpcError(null, JSON_RPC_INTERNAL_ERROR, redactMcpText(`Internal error: ${message}`, [ctx.apiKey])),
        );
      } catch {
        // Ignore secondary write failures so one broken line never stalls subsequent stdio requests.
      }
    });
  };

  const enqueueOversizedError = (): void => {
    enqueueTask(() => {
      writeResponse(
        jsonRpcError(
          null,
          JSON_RPC_INVALID_REQUEST,
          `Invalid Request: stdio line exceeds maximum size of ${maxLineBytes} bytes`,
        ),
      );
    });
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse(jsonRpcError(null, JSON_RPC_PARSE_ERROR, 'Parse error'));
      return;
    }
    try {
      const response = await server.handleMessage(parsed);
      if (response !== null) writeResponse(response);
    } catch (err) {
      const id = isRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'id') ? responseIdOf(parsed) : null;
      const message = err instanceof Error ? err.message : String(err);
      writeResponse(
        jsonRpcError(id, JSON_RPC_INTERNAL_ERROR, redactMcpText(`Internal error: ${message}`, [ctx.apiKey])),
      );
    }
  };

  const enqueueLine = (line: string): void => {
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      enqueueOversizedError();
      return;
    }
    enqueueTask(() => processLine(line));
  };

  input.setEncoding?.('utf8');
  input.on('data', (chunk: unknown) => {
    let text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    if (oversizedLine) {
      const newlineIndex = text.indexOf('\n');
      if (newlineIndex === -1) return;
      text = text.slice(newlineIndex + 1);
      oversizedLine = false;
    }
    let start = 0;
    let newlineIndex = text.indexOf('\n', start);
    while (newlineIndex !== -1) {
      const segment = text.slice(start, newlineIndex);
      const line = buffer.length > 0 ? buffer + segment : segment;
      buffer = '';
      enqueueLine(line);
      start = newlineIndex + 1;
      newlineIndex = text.indexOf('\n', start);
    }
    if (start < text.length) {
      const tail = text.slice(start);
      if (Buffer.byteLength(buffer, 'utf8') + Buffer.byteLength(tail, 'utf8') > maxLineBytes) {
        buffer = '';
        oversizedLine = true;
        enqueueOversizedError();
      } else {
        buffer += tail;
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    input.on('error', reject);
    input.on('end', () => {
      if (!oversizedLine && buffer.length > 0) {
        enqueueLine(buffer);
        buffer = '';
      }
      chain.then(() => resolve(), reject);
    });
  });
}

/** Creates a Node HTTP request listener implementing MCP Streamable HTTP (`POST`/`DELETE` `/mcp`). */
export function createStreamableHttpHandler(config: StreamableHttpConfig = {}): http.RequestListener {
  return createStreamableHttpHandlerImpl(config);
}

/** Starts a Streamable HTTP MCP server bound to the configured host and port. */
export async function serveStreamableHttp(config: StreamableHttpConfig = {}): Promise<StreamableHttpHandle> {
  return serveStreamableHttpImpl(config);
}

export const CLI_USAGE: string = `FileFairy MCP Server

Usage:
  filefairy-mcp [--transport stdio|http] [--api-key <key>] [--base-url <url>] [--timeout <ms>]
                [--host <host>] [--port <port>] [--allowed-origins <csv>]

Options:
  --transport <mode>       Transport mode: stdio or http (default stdio)
  --host <host>            HTTP bind address for --transport http (default ${HTTP_DEFAULT_HOST})
  --port <port>            HTTP listen port for --transport http (default ${HTTP_DEFAULT_PORT})
  --allowed-origins <csv>  Comma-separated extra Origin URLs allowed for HTTP requests
  --api-key <key>          API key (or set FILEFAIRY_API_KEY)
  --base-url <url>         API base URL (or set FILEFAIRY_BASE_URL; default ${DEFAULT_BASE_URL})
  --timeout <ms>           Request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}; convert_file default ${CONVERT_DEFAULT_TIMEOUT_MS})
  --version                Print the server version
  -h, --help               Show this help message

Transports:
  stdio  Newline-delimited JSON-RPC 2.0 over stdin/stdout
  http   MCP Streamable HTTP (POST/DELETE ${HTTP_DEFAULT_PATH})
`;

const CLI_VALUE_FLAGS = /* @__PURE__ */ new Set([
  '--api-key',
  '--base-url',
  '--timeout',
  '--transport',
  '--host',
  '--port',
  '--allowed-origins',
]);

function parseTimeoutFlagValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid value for --timeout: "${raw}" (expected a positive integer in milliseconds)`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid value for --timeout: "${raw}" (expected a positive integer in milliseconds)`);
  }
  return value;
}

function parsePortValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --port "${raw}" (expected integer 0..65535)`);
  }
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid --port "${raw}" (expected integer 0..65535)`);
  }
  return port;
}

function parseAllowedOriginsCsv(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const entries = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return entries.map((entry) => normalizeAllowedOrigin(entry));
}

function assignCliFlag(parsed: ParsedCliArgs, name: string, value: string): void {
  if (name === '--api-key') {
    parsed.apiKey = value;
  } else if (name === '--base-url') {
    parsed.baseUrl = value;
  } else if (name === '--timeout') {
    parsed.timeoutMs = parseTimeoutFlagValue(value);
  } else if (name === '--transport') {
    const mode = value.trim().toLowerCase();
    if (mode !== 'stdio' && mode !== 'http') {
      throw new Error(`Invalid --transport "${value}" (expected stdio or http)`);
    }
    parsed.transport = mode;
  } else if (name === '--host') {
    const host = value.trim();
    if (!host) throw new Error('Invalid --host: must not be empty');
    parsed.host = host;
  } else if (name === '--port') {
    parsed.port = parsePortValue(value);
  } else if (name === '--allowed-origins') {
    parsed.allowedOrigins = parseAllowedOriginsCsv(value);
  }
}

/** Parses CLI flags for the stdio or Streamable HTTP MCP server entrypoint. */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = { help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === '-h' || token === '--help') {
      parsed.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      parsed.version = true;
      continue;
    }
    const eqIndex = token.indexOf('=');
    const name = eqIndex === -1 ? token : token.slice(0, eqIndex);
    if (!CLI_VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown argument "${token}"`);
    }
    let value: string | undefined;
    if (eqIndex !== -1) {
      value = token.slice(eqIndex + 1);
      if (value.trim() === '') throw new Error(`Missing value for ${name}`);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.trim() === '' || value.startsWith('-')) {
        throw new Error(`Missing value for ${name}`);
      }
      index += 1;
    }
    assignCliFlag(parsed, name, value);
  }
  return parsed;
}

async function waitForHttpShutdown(handle: StreamableHttpHandle, signal?: AbortSignal): Promise<void> {
  if (signal) {
    if (signal.aborted) {
      await handle.close();
      return;
    }
    await new Promise<void>((resolve) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      handle.server.once('close', () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
    if (handle.server.listening) {
      await handle.close();
    }
    return;
  }

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.close().finally(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    handle.server.once('close', () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      resolve();
    });
  });
}

/** Runs the CLI entrypoint (stdio or Streamable HTTP) with injectable IO, env, and fetch for isolated tests. */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const rawSecrets: (string | undefined)[] = [env.FILEFAIRY_API_KEY];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    const nextToken = argv[index + 1];
    if (token === '--api-key' && nextToken !== undefined && !nextToken.startsWith('-')) {
      rawSecrets.push(nextToken);
    } else if (token.startsWith('--api-key=')) {
      rawSecrets.push(token.slice('--api-key='.length));
    }
  }
  try {
    const parsed = parseCliArgs(argv);
    rawSecrets.push(parsed.apiKey);
    if (parsed.help) {
      stdout.write(CLI_USAGE);
      return 0;
    }
    if (parsed.version) {
      stdout.write(`${MCP_SERVER_VERSION}\n`);
      return 0;
    }
    const transport = parsed.transport ?? 'stdio';
    if (transport === 'http') {
      const handle = await serveStreamableHttp({
        apiKey: parsed.apiKey ?? env.FILEFAIRY_API_KEY,
        baseUrl: parsed.baseUrl ?? env.FILEFAIRY_BASE_URL,
        fetch: io.fetch,
        timeoutMs: parsed.timeoutMs ?? io.timeoutMs,
        host: parsed.host ?? DEFAULT_HTTP_HOST,
        port: parsed.port ?? DEFAULT_HTTP_PORT,
        allowedOrigins: parsed.allowedOrigins,
      });
      stderr.write(`FileFairy MCP Streamable HTTP server listening on ${handle.url}\n`);
      io.onListening?.({ host: handle.host, port: handle.port, path: handle.path, url: handle.url });
      await waitForHttpShutdown(handle, io.signal);
      return 0;
    }
    await serveStdio(
      {
        apiKey: parsed.apiKey ?? env.FILEFAIRY_API_KEY,
        baseUrl: parsed.baseUrl ?? env.FILEFAIRY_BASE_URL,
        fetch: io.fetch,
        timeoutMs: parsed.timeoutMs ?? io.timeoutMs,
      },
      { stdin: io.stdin, stdout: io.stdout },
    );
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`${redactMcpText(message, rawSecrets)}\n`);
    return 1;
  }
}
