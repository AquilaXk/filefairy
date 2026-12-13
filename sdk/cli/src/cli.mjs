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
  filefairy convert <input> --to <format> [--out <path>] [--from <fmt>]
  filefairy jobs create --file <json>
  filefairy jobs status <id>
  filefairy jobs wait <id> [--timeout <sec>] [--interval <ms>]
  filefairy jobs delete <id>
  filefairy signed-url sign --base-id <id> --secret <secret> --job <json> [--cache-key <k>] [--exp <ts>] [--inline]
  filefairy formats [--from <fmt>] [--to <fmt>]

Global Options:
  --api-key <key>     API key (or set FILEFAIRY_API_KEY)
  --base-url <url>    API base URL (or set FILEFAIRY_BASE_URL; default ${DEFAULT_BASE_URL})
  --json              Emit machine-readable JSON output
  -h, --help          Show this help message
`;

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

async function fetchJsonOrThrow(fetchImpl, url, init) {
  const response = await fetchImpl(url, init);
  if (!response.ok) {
    throw new Error(await readErrorSummary(response));
  }
  return response.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollJobUntilDone(fetchImpl, baseUrl, jobId, apiKey, opts) {
  const timeoutSec = opts.timeoutSec ?? 120;
  const intervalMs = opts.intervalMs ?? 500;
  const deadline = Date.now() + timeoutSec * 1000;
  const maxAttempts = Math.max(10, Math.ceil((timeoutSec * 1000) / Math.max(10, intervalMs)) + 10);
  let lastStatus = 'unknown';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    const waitSec = Math.min(30, Math.max(0.05, Number((Math.max(50, remainingMs) / 1000).toFixed(2))));
    const url = `${baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}/wait?timeout=${waitSec}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: buildAuthHeaders(apiKey),
    });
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
  if (!inputPath) throw new Error('convert requires <input>');
  if (typeof toFormat !== 'string' || !toFormat.trim()) throw new Error('convert requires --to <format>');
  const apiKey = requireApiKey(ctx.apiKey);

  const fileBytes = await fs.readFile(inputPath);
  const form = new FormData();
  form.append('file', new Blob([fileBytes]), path.basename(inputPath));
  form.append('targetFormat', toFormat.trim());
  if (typeof fromFormat === 'string' && fromFormat.trim()) {
    form.append('sourceFormat', fromFormat.trim());
  }

  const endpoint = `${ctx.baseUrl}/api/v1/convert${outPath ? '?raw=true' : ''}`;
  const response = await ctx.fetch(endpoint, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey),
    body: form,
  });

  if (response.status === 202) {
    const queued = await response.json();
    if (!outPath) {
      ctx.stdout(formatJson(queued));
      return 0;
    }
    const finalJob = await pollJobUntilDone(ctx.fetch, ctx.baseUrl, queued.jobId, apiKey, {});
    if (finalJob.status !== 'completed') {
      ctx.stdout(formatJson(finalJob));
      return 1;
    }
    const downloadUrl = finalJob.result?.downloadUrl || finalJob.downloadUrl;
    if (!downloadUrl) throw new Error('Completed job returned no downloadUrl');
    const fullDownloadUrl = downloadUrl.startsWith('http') ? downloadUrl : `${ctx.baseUrl}${downloadUrl}`;
    const sameOrigin = new URL(fullDownloadUrl).origin === new URL(ctx.baseUrl).origin;
    const dlRes = await ctx.fetch(fullDownloadUrl, {
      method: 'GET',
      headers: sameOrigin ? buildAuthHeaders(apiKey) : {},
    });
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

async function handleJobs(ctx) {
  const sub = ctx.positionals[1];
  const apiKey = requireApiKey(ctx.apiKey);

  if (sub === 'create') {
    const filePath = ctx.flags.file;
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('jobs create requires --file <json>');
    }
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_CLI_JOB_JSON_BYTES) {
      throw new Error(`Job JSON file exceeds ${MAX_CLI_JOB_JSON_BYTES} bytes`);
    }
    const rawText = await fs.readFile(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(`File "${filePath}" is not valid JSON`);
    }
    const data = await fetchJsonOrThrow(ctx.fetch, `${ctx.baseUrl}/api/v1/jobs`, {
      method: 'POST',
      headers: { ...buildAuthHeaders(apiKey), 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    ctx.stdout(formatJson(data));
    return 0;
  }

  if (sub === 'status') {
    const id = ctx.positionals[2];
    if (!id) throw new Error('jobs status requires <id>');
    const data = await fetchJsonOrThrow(ctx.fetch, `${ctx.baseUrl}/api/v1/jobs/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: buildAuthHeaders(apiKey),
    });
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
    const finalJob = await pollJobUntilDone(ctx.fetch, ctx.baseUrl, id, apiKey, { timeoutSec, intervalMs });
    ctx.stdout(formatJson(finalJob));
    return finalJob.status === 'completed' ? 0 : 1;
  }

  if (sub === 'delete') {
    const id = ctx.positionals[2];
    if (!id) throw new Error('jobs delete requires <id>');
    const data = await fetchJsonOrThrow(ctx.fetch, `${ctx.baseUrl}/api/v1/jobs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildAuthHeaders(apiKey),
    });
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
  if (typeof ctx.flags.from === 'string' && ctx.flags.from.trim()) {
    params.set('source', ctx.flags.from.trim());
  }
  if (typeof ctx.flags.to === 'string' && ctx.flags.to.trim()) {
    params.set('target', ctx.flags.to.trim());
  }
  const qs = params.toString();
  const data = await fetchJsonOrThrow(ctx.fetch, `${ctx.baseUrl}/api/formats${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    headers: buildAuthHeaders(ctx.apiKey),
  });
  ctx.stdout(formatJson(data));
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
    rawSecrets.push(rawFlags['api-key'], rawFlags.secret);

    if (rawFlags.help || positionals.length === 0) {
      stdout(USAGE);
      return 0;
    }

    const baseUrl = normalizeBaseUrl(rawFlags['base-url'] ?? env.FILEFAIRY_BASE_URL);
    const apiKey = resolveApiKey(rawFlags, env);
    const ctx = {
      positionals,
      flags: rawFlags,
      baseUrl,
      apiKey,
      fetch: fetchImpl,
      stdout: (text) => stdout(redactCliText(text, rawSecrets)),
    };

    const cmd = positionals[0];
    if (cmd === 'convert') return await handleConvert(ctx);
    if (cmd === 'jobs') return await handleJobs(ctx);
    if (cmd === 'signed-url') return handleSignedUrl(ctx);
    if (cmd === 'formats') return await handleFormats(ctx);
    throw new Error(`Unknown command "${cmd}"`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`${redactCliText(message, rawSecrets)}\n`);
    return 1;
  }
}
