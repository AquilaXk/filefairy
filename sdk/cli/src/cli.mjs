import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://convert.aquilaxk.site';
const MAX_CLI_JOB_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SIGNED_URL_JOB_BYTES = 16 * 1024;
const CACHE_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EPOCH_SECONDS_RE = /^\d+$/;

const BOOLEAN_FLAGS = new Set(['help', 'inline', 'json']);

const USAGE = `FileFairy CLI

Usage:
  filefairy convert <input> --to <format> [--out <path>] [--from <fmt>] [--preset <id>] [--options <json>]
  filefairy jobs create --file <json>
  filefairy jobs status <id>
  filefairy jobs wait <id> [--timeout <sec>] [--interval <ms>]
  filefairy jobs delete <id>
  filefairy presets list|get <id>|create --file <json>|update <id> --file <json>|delete <id>
  filefairy watched-sources list|get <id>|create --file <json>|update <id> --file <json>|delete <id>|poll <id>
  filefairy storage-credentials list|create --file <json>|delete <id>
  filefairy sandbox-hashes list|register <md5|sha256> [--label <text>]|delete <md5|sha256>
  filefairy archives inspect [<file>|--storage-key <key>] [--password <pw>]
  filefairy ocr-languages
  filefairy usage
  filefairy dlq list [--limit <n>] [--offset <n>]
  filefairy dlq get <id>
  filefairy dlq replay <id>
  filefairy dlq delete <id>
  filefairy dlq clear
  filefairy webhooks dlq list|get <id>|replay <id>|delete <id>|clear
  filefairy webhooks secrets rotate (--endpoint-id <id> | --api-key-id <id>) [--grace-seconds <sec> | --grace-hours <hr>]
  filefairy signed-url sign --base-id <id> --secret <secret> --job <json> [--cache-key <k>] [--exp <ts>] [--inline]
  filefairy formats [--category <cat>] [--from <fmt>] [--to <fmt>] [--engine <eng>]

Global Options:
  --api-key <key>          API key (or set FILEFAIRY_API_KEY)
  --base-url <url>         API base URL (or set FILEFAIRY_BASE_URL; default ${DEFAULT_BASE_URL})
  --idempotency-key <key>  Idempotency-Key header for mutating POST requests
  --max-retries <n>        Automatic retries on 409/429/502/503/504 and network errors (default 0)
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help message
`;

const WEBHOOK_SECRET_TOKEN_RE = /\bwhsec_[a-fA-F0-9]{16,}\b/g;

/** Strips API keys and signing secrets before any CLI output or error reaches stdout/stderr. */
export function redactCliText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.replaceAll(secret, '***');
    }
  }
  return out;
}

function redactCliErrorText(text, secrets = []) {
  return redactCliText(text, secrets).replace(WEBHOOK_SECRET_TOKEN_RE, '***');
}

/**
 * Parses CLI flags (`--k v` / `--k=v`) and positional tokens cleanly without external deps.
 * @param {readonly string[]} argv
 * @returns {{ positionals: string[]; flags: Record<string, string | boolean | undefined> }}
 */
export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      flags[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
      continue;
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`Missing value for --${name}`);
    }
    flags[name] = next;
    i++;
  }
  return { positionals, flags };
}

function normalizeBaseUrl(rawUrl) {
  const value = (rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid --base-url "${value}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`--base-url must use http or https (got ${parsed.protocol})`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function resolveApiKey(flags, env) {
  const raw = flags['api-key'] ?? env.FILEFAIRY_API_KEY;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function requireApiKey(apiKey) {
  if (!apiKey) {
    throw new Error('Authentication required: pass --api-key or set FILEFAIRY_API_KEY');
  }
  return apiKey;
}

function buildAuthHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

async function readErrorSummary(response) {
  const text = await response.text().catch(() => '');
  if (!text) return `HTTP ${response.status} ${response.statusText}`;
  try {
    const json = JSON.parse(text);
    const detail = json?.detail || json?.error || json?.message;
    if (typeof detail === 'string' && detail.trim()) {
      return `HTTP ${response.status}: ${detail.trim()}`;
    }
  } catch {
    // Fall back to trimmed body text.
  }
  return `HTTP ${response.status}: ${text.slice(0, 300)}`;
}

const CLI_RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const CLI_RETRYABLE_IDEMPOTENT_STATUSES = new Set([409, 429, 502, 503, 504]);
const CLI_RETRY_BASE_DELAY_MS = 250;
const CLI_RETRY_MAX_DELAY_MS = 30_000;

function hasIdempotencyKeyHeader(headers) {
  if (!headers) return false;
  if (typeof headers.has === 'function') {
    return headers.has('Idempotency-Key') || headers.has('idempotency-key');
  }
  return Object.keys(headers).some((k) => k.toLowerCase() === 'idempotency-key' && Boolean(headers[k]));
}

function parseCliMaxRetries(flags) {
  const raw = flags['max-retries'];
  if (raw === undefined) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
    throw new Error('--max-retries must be an integer between 0 and 10');
  }
  return parsed;
}

function resolveCliIdempotencyKey(ctx) {
  const explicit = typeof ctx.flags['idempotency-key'] === 'string' ? ctx.flags['idempotency-key'].trim() : '';
  if (explicit) return explicit;
  return ctx.maxRetries > 0 ? crypto.randomUUID() : undefined;
}

export function parseCliRetryDelayMs(retryAfter, attempt = 0, baseDelayMs = CLI_RETRY_BASE_DELAY_MS) {
  if (retryAfter) {
    const trimmed = String(retryAfter).trim();
    if (trimmed !== '') {
      if (/^\d+$/.test(trimmed)) {
        return Math.min(CLI_RETRY_MAX_DELAY_MS, Math.max(0, Number.parseInt(trimmed, 10) * 1000));
      }
      const parsedDate = Date.parse(trimmed);
      if (!Number.isNaN(parsedDate)) {
        return Math.min(CLI_RETRY_MAX_DELAY_MS, Math.max(0, parsedDate - Date.now()));
      }
    }
  }
  return Math.min(CLI_RETRY_MAX_DELAY_MS, Math.max(0, baseDelayMs) * 2 ** Math.max(0, attempt));
}

async function fetchWithCliRetry(ctx, url, initOrFactory, retryable) {
  const maxRetries = retryable ? ctx.maxRetries : 0;
  for (let attempt = 0; ; attempt++) {
    const init = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
    const retryableStatuses = hasIdempotencyKeyHeader(init?.headers)
      ? CLI_RETRYABLE_IDEMPOTENT_STATUSES
      : CLI_RETRYABLE_STATUSES;
    try {
      const response = await ctx.fetch(url, init);
      if (response.ok || !retryableStatuses.has(response.status) || attempt >= maxRetries) {
        return response;
      }
      const delayMs = parseCliRetryDelayMs(response.headers?.get?.('retry-after'), attempt, ctx.retryBaseDelayMs);
      await response.body?.cancel?.().catch(() => undefined);
      await sleep(delayMs);
    } catch (err) {
      if (attempt >= maxRetries) throw err;
      await sleep(parseCliRetryDelayMs(null, attempt, ctx.retryBaseDelayMs));
    }
  }
}

async function fetchJsonOrThrow(fetchImpl, url, init, ctx = undefined, retryable = false) {
  const response = ctx ? await fetchWithCliRetry(ctx, url, init, retryable) : await fetchImpl(url, init);
  if (!response.ok) {
    throw new Error(await readErrorSummary(response));
  }
  if (response.status === 204 || response.status === 205) {
    return { success: true, deleted: true };
  }
  if (typeof response.text === 'function') {
    const raw = await response.text();
    if (!raw || !raw.trim()) {
      return { success: true, deleted: true };
    }
    return JSON.parse(raw);
  }
  return response.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollJobUntilDone(fetchImpl, baseUrl, jobId, apiKey, opts, ctx = undefined) {
  const timeoutSec = opts.timeoutSec ?? 120;
  const intervalMs = opts.intervalMs ?? 500;
  const deadline = Date.now() + timeoutSec * 1000;
  const maxAttempts = Math.max(10, Math.ceil((timeoutSec * 1000) / Math.max(10, intervalMs)) + 10);
  let lastStatus = 'unknown';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    const waitSec = Math.min(30, Math.max(0.05, Number((Math.max(50, remainingMs) / 1000).toFixed(2))));
    const url = `${baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}/wait?timeout=${waitSec}`;
    const init = {
      method: 'GET',
      headers: buildAuthHeaders(apiKey),
    };
    const response = ctx ? await fetchWithCliRetry(ctx, url, init, true) : await fetchImpl(url, init);
    if (!response.ok) {
      throw new Error(await readErrorSummary(response));
    }
    const statusBody = await response.json();
    const status = String(statusBody?.status || '');
    if (status) lastStatus = status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      return statusBody;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for job "${jobId}" after ${timeoutSec}s (last status: ${lastStatus})`);
    }
    const pauseMs = response.status === 202 && statusBody?.timedOut ? Math.min(intervalMs, 50) : intervalMs;
    await sleep(Math.min(pauseMs, Math.max(10, deadline - Date.now())));
  }
  throw new Error(`Timed out waiting for job "${jobId}" after ${timeoutSec}s (last status: ${lastStatus})`);
}

function formatJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Computes a FileFairy Signed URL locally without transmitting the signing secret. */
export function signSignedUrl({ baseUrl, baseId, secret, jobJson, cacheKey, exp, inline }) {
  const cleanBaseUrl = normalizeBaseUrl(baseUrl);
  if (!baseId || typeof baseId !== 'string') {
    throw new Error('--base-id is required');
  }
  if (!secret || typeof secret !== 'string') {
    throw new Error('--secret is required');
  }
  if (typeof jobJson !== 'string' || !jobJson.trim()) {
    throw new Error('--job must be a non-empty JSON string');
  }
  let parsedJob;
  try {
    parsedJob = JSON.parse(jobJson);
  } catch {
    throw new Error('--job is not valid JSON');
  }
  if (!parsedJob || typeof parsedJob !== 'object' || Array.isArray(parsedJob)) {
    throw new Error('--job must be a JSON object');
  }
  const jobBytes = Buffer.byteLength(jobJson, 'utf8');
  if (jobBytes > MAX_SIGNED_URL_JOB_BYTES) {
    throw new Error(`--job payload exceeds ${MAX_SIGNED_URL_JOB_BYTES} bytes`);
  }
  if (cacheKey !== undefined && !CACHE_KEY_RE.test(cacheKey)) {
    throw new Error('--cache-key must match [A-Za-z0-9._:-]{1,128}');
  }
  if (exp !== undefined && !EPOCH_SECONDS_RE.test(String(exp))) {
    throw new Error('--exp must be a non-negative Unix epoch timestamp in seconds');
  }

  const rawJobParam = Buffer.from(jobJson, 'utf8').toString('base64url');
  const expStr = exp !== undefined ? String(exp) : undefined;
  const canonical = expStr !== undefined
    ? `${baseId}\n${rawJobParam}\n${cacheKey ?? ''}\n${expStr}`
    : `${baseId}\n${rawJobParam}\n${cacheKey ?? ''}`;
  const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

  const query = new URLSearchParams({ job: rawJobParam, s: signature });
  if (cacheKey !== undefined) query.set('cache_key', cacheKey);
  if (expStr !== undefined) query.set('exp', expStr);
  if (inline) query.set('inline', '1');

  const url = `${cleanBaseUrl}/api/v1/signed-urls/${encodeURIComponent(baseId)}/run?${query.toString()}`;
  return { url, baseId, signature, ...(cacheKey !== undefined ? { cacheKey } : {}), ...(expStr !== undefined ? { exp: Number(expStr) } : {}) };
}

async function handleConvert(ctx) {
  const inputPath = ctx.positionals[1];
  const toFormat = ctx.flags.to;
  const fromFormat = ctx.flags.from;
  const outPath = ctx.flags.out;
  const presetId = ctx.flags.preset;
  const rawOptions = ctx.flags.options;
  if (!inputPath) throw new Error('convert requires <input>');
  const hasPreset = typeof presetId === 'string' && presetId.trim().length > 0;
  if (!hasPreset && (typeof toFormat !== 'string' || !toFormat.trim())) {
    throw new Error('convert requires --to <format> (or --preset <id>)');
  }
  let normalizedOptionsJson;
  if (rawOptions !== undefined) {
    if (typeof rawOptions !== 'string' || !rawOptions.trim()) {
      throw new Error('--options must be a non-empty JSON object string');
    }
    let parsedOptions;
    try {
      parsedOptions = JSON.parse(rawOptions);
    } catch {
      throw new Error('--options is not valid JSON');
    }
    if (!parsedOptions || typeof parsedOptions !== 'object' || Array.isArray(parsedOptions)) {
      throw new Error('--options must be a JSON object');
    }
    normalizedOptionsJson = JSON.stringify(parsedOptions);
  }
  const apiKey = requireApiKey(ctx.apiKey);

  const fileBytes = await fs.readFile(inputPath);
  const idempotencyKey = resolveCliIdempotencyKey(ctx);
  const headers = {
    ...buildAuthHeaders(apiKey),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  };
  const buildForm = () => {
    const form = new FormData();
    form.append('file', new Blob([fileBytes]), path.basename(inputPath));
    if (typeof toFormat === 'string' && toFormat.trim()) {
      form.append('targetFormat', toFormat.trim());
    }
    if (typeof fromFormat === 'string' && fromFormat.trim()) {
      form.append('sourceFormat', fromFormat.trim());
    }
    if (hasPreset) {
      form.append('presetId', presetId.trim());
    }
    if (normalizedOptionsJson !== undefined) {
      form.append('options', normalizedOptionsJson);
    }
    return form;
  };

  const endpoint = `${ctx.baseUrl}/api/v1/convert${outPath ? '?raw=true' : ''}`;
  const response = await fetchWithCliRetry(
    ctx,
    endpoint,
    () => ({
      method: 'POST',
      headers,
      body: buildForm(),
    }),
    Boolean(idempotencyKey)
  );

  if (response.status === 202) {
    const queued = await response.json();
    if (!outPath) {
      ctx.stdout(formatJson(queued));
      return 0;
    }
    const finalJob = await pollJobUntilDone(ctx.fetch, ctx.baseUrl, queued.jobId, apiKey, {}, ctx);
    if (finalJob.status !== 'completed') {
      ctx.stdout(formatJson(finalJob));
      return 1;
    }
    const downloadUrl = finalJob.result?.downloadUrl || finalJob.downloadUrl;
    if (!downloadUrl) throw new Error('Completed job returned no downloadUrl');
    const fullDownloadUrl = downloadUrl.startsWith('http') ? downloadUrl : `${ctx.baseUrl}${downloadUrl}`;
    const sameOrigin = new URL(fullDownloadUrl).origin === new URL(ctx.baseUrl).origin;
    const dlRes = await fetchWithCliRetry(
      ctx,
      fullDownloadUrl,
      {
        method: 'GET',
        headers: sameOrigin ? buildAuthHeaders(apiKey) : {},
      },
      true
    );
    if (!dlRes.ok) throw new Error(await readErrorSummary(dlRes));
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    await fs.writeFile(outPath, dlBuf);
    ctx.stdout(formatJson({ success: true, jobId: queued.jobId, outPath, bytes: dlBuf.length }));
    return 0;
  }

  if (!response.ok) {
    throw new Error(await readErrorSummary(response));
  }

  if (outPath) {
    const resultBuf = Buffer.from(await response.arrayBuffer());
    await fs.writeFile(outPath, resultBuf);
    ctx.stdout(formatJson({ success: true, outPath, bytes: resultBuf.length }));
    return 0;
  }

  ctx.stdout(formatJson(await response.json()));
  return 0;
}

async function readJsonPayloadFile(filePath, maxBytes, label) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error(`${label} requires --file <json>`);
  }
  const stat = await fs.stat(filePath);
  if (stat.size > maxBytes) {
    throw new Error(`JSON file exceeds ${maxBytes} bytes`);
  }
  const rawText = await fs.readFile(filePath, 'utf8');
  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error(`File "${filePath}" is not valid JSON`);
  }
}

async function handleJobs(ctx) {
  const sub = ctx.positionals[1];
  const apiKey = requireApiKey(ctx.apiKey);

  if (sub === 'create') {
    const parsed = await readJsonPayloadFile(ctx.flags.file, MAX_CLI_JOB_JSON_BYTES, 'jobs create');
    const idempotencyKey = resolveCliIdempotencyKey(ctx);
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${ctx.baseUrl}/api/v1/jobs`,
      {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiKey),
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(parsed),
      },
      ctx,
      Boolean(idempotencyKey)
    );
    ctx.stdout(formatJson(data));
    return 0;
  }

  if (sub === 'status') {
    const id = ctx.positionals[2];
    if (!id) throw new Error('jobs status requires <id>');
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${ctx.baseUrl}/api/v1/jobs/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: buildAuthHeaders(apiKey),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }

  if (sub === 'wait') {
    const id = ctx.positionals[2];
    if (!id) throw new Error('jobs wait requires <id>');
    const timeoutSec = ctx.flags.timeout !== undefined ? Number(ctx.flags.timeout) : 120;
    const intervalMs = ctx.flags.interval !== undefined ? Number(ctx.flags.interval) : 500;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error('--timeout must be a positive number of seconds');
    if (!Number.isFinite(intervalMs) || intervalMs < 10) throw new Error('--interval must be at least 10 ms');
    const finalJob = await pollJobUntilDone(ctx.fetch, ctx.baseUrl, id, apiKey, { timeoutSec, intervalMs }, ctx);
    ctx.stdout(formatJson(finalJob));
    return finalJob.status === 'completed' ? 0 : 1;
  }

  if (sub === 'delete') {
    const id = ctx.positionals[2];
    if (!id) throw new Error('jobs delete requires <id>');
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${ctx.baseUrl}/api/v1/jobs/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: buildAuthHeaders(apiKey),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }

  throw new Error(`Unknown jobs subcommand "${sub || ''}"`);
}

function handleSignedUrl(ctx) {
  const sub = ctx.positionals[1];
  if (sub !== 'sign') {
    throw new Error(`Unknown signed-url subcommand "${sub || ''}"`);
  }
  const signed = signSignedUrl({
    baseUrl: ctx.baseUrl,
    baseId: ctx.flags['base-id'],
    secret: ctx.flags.secret,
    jobJson: ctx.flags.job,
    cacheKey: ctx.flags['cache-key'],
    exp: ctx.flags.exp,
    inline: Boolean(ctx.flags.inline),
  });
  ctx.stdout(ctx.flags.json ? formatJson(signed) : `${signed.url}\n`);
  return 0;
}

async function handleFormats(ctx) {
  const params = new URLSearchParams();
  if (typeof ctx.flags.category === 'string' && ctx.flags.category.trim()) {
    params.set('category', ctx.flags.category.trim());
  }
  if (typeof ctx.flags.from === 'string' && ctx.flags.from.trim()) {
    params.set('source', ctx.flags.from.trim());
  }
  if (typeof ctx.flags.to === 'string' && ctx.flags.to.trim()) {
    params.set('target', ctx.flags.to.trim());
  }
  if (typeof ctx.flags.engine === 'string' && ctx.flags.engine.trim()) {
    params.set('engine', ctx.flags.engine.trim());
  }
  const qs = params.toString();
  const data = await fetchJsonOrThrow(
    ctx.fetch,
    `${ctx.baseUrl}/api/formats${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: buildAuthHeaders(ctx.apiKey),
    },
    ctx,
    true
  );
  ctx.stdout(formatJson(data));
  return 0;
}

const MAX_RESOURCE_JSON_BYTES = 256 * 1024;
const SANDBOX_HASH_HEX_RE = /^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{64})$/;

async function handleCrudResource(ctx, resourceLabel, apiPath, options = {}) {
  const sub = ctx.positionals[1];
  const apiKey = requireApiKey(ctx.apiKey);
  const endpoint = `${ctx.baseUrl}${apiPath}`;

  if (sub === 'list') {
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      { method: 'GET', headers: buildAuthHeaders(apiKey) },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'get' && options.allowGet) {
    const id = ctx.positionals[2];
    if (!id) throw new Error(`${resourceLabel} get requires <id>`);
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${endpoint}/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: buildAuthHeaders(apiKey),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'create') {
    const parsed = await readJsonPayloadFile(ctx.flags.file, MAX_RESOURCE_JSON_BYTES, `${resourceLabel} create`);
    const idempotencyKey = resolveCliIdempotencyKey(ctx);
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiKey),
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(parsed),
      },
      ctx,
      Boolean(idempotencyKey)
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'update' && options.allowPatch) {
    const id = ctx.positionals[2];
    if (!id) throw new Error(`${resourceLabel} update requires <id>`);
    const parsed = await readJsonPayloadFile(ctx.flags.file, MAX_RESOURCE_JSON_BYTES, `${resourceLabel} update`);
    const data = await fetchJsonOrThrow(ctx.fetch, `${endpoint}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { ...buildAuthHeaders(apiKey), 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'delete') {
    const id = ctx.positionals[2];
    if (!id) throw new Error(`${resourceLabel} delete requires <id>`);
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${endpoint}/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        headers: buildAuthHeaders(apiKey),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'poll' && options.allowPoll) {
    const id = ctx.positionals[2];
    if (!id) throw new Error(`${resourceLabel} poll requires <id>`);
    const data = await fetchJsonOrThrow(ctx.fetch, `${endpoint}/${encodeURIComponent(id)}/poll`, {
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
    });
    ctx.stdout(formatJson(data));
    return 0;
  }
  throw new Error(`Unknown ${resourceLabel} subcommand "${sub || ''}"`);
}

async function handleSandboxHashes(ctx) {
  const sub = ctx.positionals[1];
  const apiKey = requireApiKey(ctx.apiKey);
  const endpoint = `${ctx.baseUrl}/api/v1/sandbox/hashes`;

  if (sub === 'list') {
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      { method: 'GET', headers: buildAuthHeaders(apiKey) },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'register') {
    const hash = ctx.positionals[2];
    if (!hash || !SANDBOX_HASH_HEX_RE.test(hash)) {
      throw new Error('sandbox-hashes register requires a 32-character MD5 or 64-character SHA-256 hex digest');
    }
    const label = typeof ctx.flags.label === 'string' && ctx.flags.label.trim() ? ctx.flags.label.trim() : undefined;
    const idempotencyKey = resolveCliIdempotencyKey(ctx);
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      {
        method: 'POST',
        headers: {
          ...buildAuthHeaders(apiKey),
          'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify({ hash: hash.toLowerCase(), ...(label ? { label } : {}) }),
      },
      ctx,
      Boolean(idempotencyKey)
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'delete') {
    const hash = ctx.positionals[2];
    if (!hash || !SANDBOX_HASH_HEX_RE.test(hash)) {
      throw new Error('sandbox-hashes delete requires a 32-character MD5 or 64-character SHA-256 hex digest');
    }
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${endpoint}/${encodeURIComponent(hash.toLowerCase())}`,
      {
        method: 'DELETE',
        headers: buildAuthHeaders(apiKey),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  throw new Error(`Unknown sandbox-hashes subcommand "${sub || ''}"`);
}

async function handleArchives(ctx) {
  const sub = ctx.positionals[1];
  if (sub !== 'inspect') {
    throw new Error(`Unknown archives subcommand "${sub || ''}"`);
  }
  const apiKey = requireApiKey(ctx.apiKey);
  const password = typeof ctx.flags.password === 'string' && ctx.flags.password ? ctx.flags.password : undefined;
  const storageKey = typeof ctx.flags['storage-key'] === 'string' && ctx.flags['storage-key'].trim()
    ? ctx.flags['storage-key'].trim()
    : undefined;
  const endpoint = `${ctx.baseUrl}/api/v1/archives/inspect`;

  if (storageKey) {
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      {
        method: 'POST',
        headers: { ...buildAuthHeaders(apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify({ storageKey, ...(password ? { password } : {}) }),
      },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }

  const inputPath = ctx.positionals[2];
  if (!inputPath) throw new Error('archives inspect requires <file> or --storage-key <key>');
  const bytes = await fs.readFile(inputPath);
  const buildForm = () => {
    const form = new FormData();
    form.append('file', new Blob([bytes]), path.basename(inputPath));
    if (password) form.append('password', password);
    return form;
  };
  const data = await fetchJsonOrThrow(
    ctx.fetch,
    endpoint,
    () => ({
      method: 'POST',
      headers: buildAuthHeaders(apiKey),
      body: buildForm(),
    }),
    ctx,
    true
  );
  ctx.stdout(formatJson(data));
  return 0;
}

async function handleOcrLanguages(ctx) {
  const apiKey = requireApiKey(ctx.apiKey);
  const data = await fetchJsonOrThrow(
    ctx.fetch,
    `${ctx.baseUrl}/api/v1/ocr/languages`,
    {
      method: 'GET',
      headers: buildAuthHeaders(apiKey),
    },
    ctx,
    true
  );
  ctx.stdout(formatJson(data));
  return 0;
}

function parseDlqPagination(flags) {
  const params = new URLSearchParams();
  if (flags.limit !== undefined) {
    const raw = String(flags.limit).trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 500) {
      throw new Error('--limit must be an integer between 1 and 500');
    }
    params.set('limit', String(parsed));
  }
  if (flags.offset !== undefined) {
    const raw = String(flags.offset).trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error('--offset must be a non-negative integer');
    }
    params.set('offset', String(parsed));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

async function handleUsage(ctx) {
  const apiKey = requireApiKey(ctx.apiKey);
  const data = await fetchJsonOrThrow(
    ctx.fetch,
    `${ctx.baseUrl}/api/keys/usage`,
    { method: 'GET', headers: buildAuthHeaders(apiKey) },
    ctx,
    true
  );
  ctx.stdout(formatJson(data));
  return 0;
}

async function handleDlq(ctx) {
  const sub = ctx.positionals[1];
  const apiKey = requireApiKey(ctx.apiKey);
  const endpoint = `${ctx.baseUrl}/api/webhooks/dlq`;

  if (sub === 'list') {
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      `${endpoint}${parseDlqPagination(ctx.flags)}`,
      { method: 'GET', headers: buildAuthHeaders(apiKey) },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'clear') {
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      endpoint,
      { method: 'DELETE', headers: buildAuthHeaders(apiKey) },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  if (sub === 'get' || sub === 'replay' || sub === 'delete') {
    const id = ctx.positionals[2];
    if (!id) throw new Error(`dlq ${sub} requires <id>`);
    const itemUrl = `${endpoint}/${encodeURIComponent(id)}`;
    if (sub === 'get') {
      const data = await fetchJsonOrThrow(
        ctx.fetch,
        itemUrl,
        { method: 'GET', headers: buildAuthHeaders(apiKey) },
        ctx,
        true
      );
      ctx.stdout(formatJson(data));
      return 0;
    }
    if (sub === 'replay') {
      const data = await fetchJsonOrThrow(ctx.fetch, `${itemUrl}/replay`, {
        method: 'POST',
        headers: buildAuthHeaders(apiKey),
      });
      ctx.stdout(formatJson(data));
      return 0;
    }
    const data = await fetchJsonOrThrow(
      ctx.fetch,
      itemUrl,
      { method: 'DELETE', headers: buildAuthHeaders(apiKey) },
      ctx,
      true
    );
    ctx.stdout(formatJson(data));
    return 0;
  }
  throw new Error(`Unknown dlq subcommand "${sub || ''}"`);
}

const WEBHOOK_SECRET_ID_MAX_LEN = 255;
const WEBHOOK_GRACE_MIN_SECONDS = 60;
const WEBHOOK_GRACE_MAX_SECONDS = 604800;

function parseWebhookGraceSeconds(flags) {
  const hasSec = flags['grace-seconds'] !== undefined;
  const hasHours = flags['grace-hours'] !== undefined;
  if (hasSec && hasHours) {
    throw new Error('Pass either --grace-seconds or --grace-hours, not both');
  }
  if (hasSec) {
    const raw = String(flags['grace-seconds']).trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < WEBHOOK_GRACE_MIN_SECONDS || parsed > WEBHOOK_GRACE_MAX_SECONDS) {
      throw new Error(`--grace-seconds must be an integer between ${WEBHOOK_GRACE_MIN_SECONDS} and ${WEBHOOK_GRACE_MAX_SECONDS}`);
    }
    return parsed;
  }
  if (hasHours) {
    const raw = String(flags['grace-hours']).trim();
    const hours = Number(raw);
    if (!raw || !Number.isFinite(hours) || hours <= 0) {
      throw new Error('--grace-hours must be a positive number (between 60s and 168h)');
    }
    const seconds = Math.round(hours * 3600);
    if (!Number.isSafeInteger(seconds) || seconds < WEBHOOK_GRACE_MIN_SECONDS || seconds > WEBHOOK_GRACE_MAX_SECONDS) {
      throw new Error(`--grace-hours converts to ${seconds}s, outside ${WEBHOOK_GRACE_MIN_SECONDS}..${WEBHOOK_GRACE_MAX_SECONDS}s`);
    }
    return seconds;
  }
  return undefined;
}

async function handleWebhookSecrets(ctx) {
  const action = ctx.positionals[2];
  if (action !== 'rotate') {
    throw new Error(`Unknown webhooks secrets subcommand "${action || ''}"`);
  }
  const apiKey = requireApiKey(ctx.apiKey);
  const endpointId = typeof ctx.flags['endpoint-id'] === 'string' && ctx.flags['endpoint-id'].trim()
    ? ctx.flags['endpoint-id'].trim()
    : undefined;
  const apiKeyId = typeof ctx.flags['api-key-id'] === 'string' && ctx.flags['api-key-id'].trim()
    ? ctx.flags['api-key-id'].trim()
    : undefined;
  if (!endpointId && !apiKeyId) {
    throw new Error('webhooks secrets rotate requires --endpoint-id <id> or --api-key-id <id>');
  }
  if (endpointId && apiKeyId) {
    throw new Error('Pass either --endpoint-id or --api-key-id, not both');
  }
  if (endpointId && endpointId.length > WEBHOOK_SECRET_ID_MAX_LEN) {
    throw new Error(`--endpoint-id must be at most ${WEBHOOK_SECRET_ID_MAX_LEN} characters`);
  }
  if (apiKeyId && apiKeyId.length > WEBHOOK_SECRET_ID_MAX_LEN) {
    throw new Error(`--api-key-id must be at most ${WEBHOOK_SECRET_ID_MAX_LEN} characters`);
  }
  const graceSeconds = parseWebhookGraceSeconds(ctx.flags);
  const payload = {
    ...(endpointId ? { endpointId } : {}),
    ...(apiKeyId ? { apiKeyId } : {}),
    ...(graceSeconds !== undefined ? { graceSeconds } : {}),
  };
  const idempotencyKey = resolveCliIdempotencyKey(ctx);
  const data = await fetchJsonOrThrow(
    ctx.fetch,
    `${ctx.baseUrl}/api/v1/webhooks/secrets/rotate`,
    {
      method: 'POST',
      headers: {
        ...buildAuthHeaders(apiKey),
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(payload),
    },
    ctx,
    Boolean(idempotencyKey)
  );
  if (ctx.flags.json) {
    ctx.stdout(formatJson(data));
    return 0;
  }
  const lines = [
    'Webhook secret rotated successfully.',
    `New secret: ${data.secret}`,
    `Grace period: ${data.graceSeconds}s`,
  ];
  if (typeof data.previousExpiresAt === 'number' && Number.isFinite(data.previousExpiresAt)) {
    lines.push(`Previous secret expires: ${new Date(data.previousExpiresAt).toISOString()}`);
  } else if (typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt)) {
    lines.push(`Grace period expires: ${new Date(data.expiresAt).toISOString()}`);
  }
  lines.push('Store this secret securely; it is returned only once.');
  ctx.stdout(`${lines.join('\n')}\n`);
  return 0;
}

/** Runs the FileFairy CLI entrypoint with injectable IO/env/fetch for isolated unit testing. */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((chunk) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk) => process.stderr.write(chunk));
  const env = io.env ?? process.env;
  const fetchImpl = io.fetch ?? globalThis.fetch;

  let rawFlags = {};
  let positionals = [];
  const rawSecrets = [env.FILEFAIRY_API_KEY];
  try {
    const parsed = parseArgs(argv);
    rawFlags = parsed.flags;
    positionals = parsed.positionals;
    rawSecrets.push(rawFlags['api-key'], rawFlags.secret, rawFlags.password);

    if (rawFlags.help || positionals.length === 0) {
      stdout(USAGE);
      return 0;
    }

    const baseUrl = normalizeBaseUrl(rawFlags['base-url'] ?? env.FILEFAIRY_BASE_URL);
    const apiKey = resolveApiKey(rawFlags, env);
    const maxRetries = parseCliMaxRetries(rawFlags);
    const ctx = {
      positionals,
      flags: rawFlags,
      baseUrl,
      apiKey,
      maxRetries,
      retryBaseDelayMs: io.retryBaseDelayMs ?? CLI_RETRY_BASE_DELAY_MS,
      fetch: fetchImpl,
      stdout: (text) => stdout(redactCliText(text, rawSecrets)),
    };

    const cmd = positionals[0];
    if (cmd === 'convert') return await handleConvert(ctx);
    if (cmd === 'jobs') return await handleJobs(ctx);
    if (cmd === 'presets') return await handleCrudResource(ctx, 'presets', '/api/v1/presets', { allowGet: true, allowPatch: true });
    if (cmd === 'watched-sources') return await handleCrudResource(ctx, 'watched-sources', '/api/v1/watched-sources', { allowGet: true, allowPatch: true, allowPoll: true });
    if (cmd === 'storage-credentials') return await handleCrudResource(ctx, 'storage-credentials', '/api/v1/storage/credentials');
    if (cmd === 'sandbox-hashes') return await handleSandboxHashes(ctx);
    if (cmd === 'archives') return await handleArchives(ctx);
    if (cmd === 'ocr-languages') return await handleOcrLanguages(ctx);
    if (cmd === 'usage') return await handleUsage(ctx);
    if (cmd === 'dlq') return await handleDlq(ctx);
    if (cmd === 'webhooks') {
      if (positionals[1] === 'dlq') {
        return await handleDlq({ ...ctx, positionals: ['dlq', ...positionals.slice(2)] });
      }
      if (positionals[1] === 'secrets') {
        return await handleWebhookSecrets(ctx);
      }
      throw new Error(`Unknown webhooks subcommand "${positionals[1] || ''}"`);
    }
    if (cmd === 'signed-url') return handleSignedUrl(ctx);
    if (cmd === 'formats') return await handleFormats(ctx);
    throw new Error(`Unknown command "${cmd}"`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`${redactCliErrorText(message, rawSecrets)}\n`);
    return 1;
  }
}
