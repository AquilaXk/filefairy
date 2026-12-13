#!/usr/bin/env node
/**
 * Automated synthetic canary probe for EasyConvert public and internal endpoints.
 *
 *   node scripts/run-canary-probe.mjs --base-url https://convert.aquilaxk.site --mode public
 *   node scripts/run-canary-probe.mjs --base-url http://127.0.0.1:8090 --mode internal --allow-http
 *
 * Modes:
 *   public   - Zero-secret, zero-credit external canary: /api/health, /api/formats, / (CSP nonce),
 *              POST /api/convert (400 invalid_options), POST /api/v1/convert (401 problem+json),
 *              GET /api/health/conversion (404 edge isolation).
 *   internal - Loopback canary: /api/health, /api/formats, POST /api/convert (400 invalid_options),
 *              POST /api/v1/convert (401 problem+json), GET /api/health/conversion (200 1x1 PNG).
 *
 * Optional: --api-key-env <VAR> adds an authenticated POST /api/v1/convert CSV->JSON canary.
 *
 * Exit codes: 0 passed, 1 canary check failed, 2 invalid CLI arguments.
 */
import node_path from 'node:path';
import node_url from 'node:url';

const EXIT_OK = 0;
const EXIT_CANARY_FAILED = 1;
const EXIT_USAGE_ERROR = 2;

const DEFAULT_MODE = 'public';
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 15_000;
const DEFAULT_MAX_LATENCY_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

const MAX_RETRIES = 5;
const MAX_RETRY_DELAY_MS = 60_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MIN_FORMAT_COUNT = 300;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_OFFSET = 8;
const PNG_IHDR_LENGTH = 13;
const PNG_MIN_BYTES = 33;
const PPM_1X1_BYTES = Buffer.from([0x50, 0x36, 0x0a, 0x31, 0x20, 0x31, 0x0a, 0x32, 0x35, 0x35, 0x0a, 0xff, 0x00, 0x00]);
const CANARY_CSV_BYTES = Buffer.from('name,value\ncanary,42\n', 'utf8');
const MULTIPART_BOUNDARY = '----EasyConvertCanaryBoundary7a9e1c3f';

class CanaryUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CanaryUsageError';
  }
}

class CanaryProbeError extends Error {
  constructor(probe, message, latencyMs = 0) {
    super(`${probe}: ${message}`);
    this.name = 'CanaryProbeError';
    this.probe = probe;
    this.latencyMs = latencyMs;
  }
}

function scrubSecret(text, secret) {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

function parsePositiveInt(raw, flag, min, max) {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new CanaryUsageError(`${flag} must be an integer between ${min} and ${max}`);
  }
  return num;
}

export function parseCanaryArgs(argv) {
  const options = {
    baseUrl: '',
    mode: DEFAULT_MODE,
    retries: DEFAULT_RETRIES,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    apiKeyEnv: '',
    allowHttp: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-http') {
      options.allowHttp = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new CanaryUsageError(`${arg} requires a value`);
    }
    i += 1;
    switch (arg) {
      case '--base-url':
        options.baseUrl = next;
        break;
      case '--mode':
        if (next !== 'public' && next !== 'internal') {
          throw new CanaryUsageError(`--mode must be "public" or "internal", got "${next}"`);
        }
        options.mode = next;
        break;
      case '--retries':
        options.retries = parsePositiveInt(next, '--retries', 1, MAX_RETRIES);
        break;
      case '--retry-delay-ms':
        options.retryDelayMs = parsePositiveInt(next, '--retry-delay-ms', 0, MAX_RETRY_DELAY_MS);
        break;
      case '--max-latency-ms':
        options.maxLatencyMs = parsePositiveInt(next, '--max-latency-ms', 1, MAX_TIMEOUT_MS);
        break;
      case '--timeout-ms':
        options.timeoutMs = parsePositiveInt(next, '--timeout-ms', 1, MAX_TIMEOUT_MS);
        break;
      case '--api-key-env':
        if (!/^[A-Z_][A-Z0-9_]*$/.test(next)) {
          throw new CanaryUsageError(`--api-key-env must be an uppercase env variable name, got "${next}"`);
        }
        options.apiKeyEnv = next;
        break;
      default:
        throw new CanaryUsageError(`unknown argument "${arg}"`);
    }
  }

  if (!options.baseUrl) throw new CanaryUsageError('--base-url is required');
  let parsed;
  try {
    parsed = new URL(options.baseUrl);
  } catch {
    throw new CanaryUsageError(`invalid --base-url "${options.baseUrl}"`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CanaryUsageError('--base-url must not include embedded credentials');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CanaryUsageError('--base-url must use https:// or http://');
  }
  if (options.mode === 'public' && parsed.protocol !== 'https:' && !options.allowHttp) {
    throw new CanaryUsageError('public mode requires https:// unless --allow-http is set');
  }
  options.baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  return options;
}

function buildMultipartBody(filePart, fields) {
  const chunks = [];
  chunks.push(
    Buffer.from(
      `--${MULTIPART_BOUNDARY}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filePart.filename}"\r\n` +
        `Content-Type: ${filePart.contentType}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(filePart.bytes);
  chunks.push(Buffer.from('\r\n', 'utf8'));

  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${MULTIPART_BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  }
  chunks.push(Buffer.from(`--${MULTIPART_BOUNDARY}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${MULTIPART_BOUNDARY}`,
  };
}

async function readBoundedBytes(response, probe, latencyMs) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CanaryProbeError(probe, `response exceeded ${MAX_RESPONSE_BYTES} bytes`, latencyMs);
      }
      parts.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, total);
}

async function timedRequest(probe, url, init, config, secret) {
  const startedAt = performance.now();
  let response;
  let body;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    body = await readBoundedBytes(response, probe, Math.round(performance.now() - startedAt));
  } catch (err) {
    if (err instanceof CanaryProbeError) throw err;
    const latencyMs = Math.round(performance.now() - startedAt);
    const detail = scrubSecret(err instanceof Error ? err.message : String(err), secret);
    throw new CanaryProbeError(probe, `network/timeout error: ${detail}`, latencyMs);
  }
  const latencyMs = Math.round(performance.now() - startedAt);
  if (latencyMs > config.maxLatencyMs) {
    throw new CanaryProbeError(
      probe,
      `latency ${latencyMs}ms exceeded maxLatencyMs (${config.maxLatencyMs}ms)`,
      latencyMs
    );
  }
  return { status: response.status, headers: response.headers, body, latencyMs };
}

function parseJsonBody(probe, body, latencyMs, secret) {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    const snippet = scrubSecret(body.toString('utf8').slice(0, 120), secret);
    throw new CanaryProbeError(probe, `invalid JSON body: ${snippet}`, latencyMs);
  }
}

function assertPng1x1(probe, bytes, latencyMs) {
  if (bytes.length < PNG_MIN_BYTES) {
    throw new CanaryProbeError(probe, `PNG too short (${bytes.length} bytes)`, latencyMs);
  }
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new CanaryProbeError(probe, 'response does not begin with PNG signature', latencyMs);
  }
  const ihdrLen = bytes.readUInt32BE(PNG_IHDR_OFFSET);
  const ihdrTag = bytes.subarray(PNG_IHDR_OFFSET + 4, PNG_IHDR_OFFSET + 8).toString('ascii');
  if (ihdrLen !== PNG_IHDR_LENGTH || ihdrTag !== 'IHDR') {
    throw new CanaryProbeError(probe, `invalid PNG IHDR chunk (tag=${ihdrTag}, len=${ihdrLen})`, latencyMs);
  }
  const width = bytes.readUInt32BE(PNG_IHDR_OFFSET + 8);
  const height = bytes.readUInt32BE(PNG_IHDR_OFFSET + 12);
  if (width !== 1 || height !== 1) {
    throw new CanaryProbeError(probe, `expected 1x1 PNG, got ${width}x${height}`, latencyMs);
  }
}

async function probeHealth(config, secret) {
  const res = await timedRequest('health', `${config.baseUrl}/api/health`, { method: 'GET' }, config, secret);
  if (res.status !== HTTP_OK) {
    throw new CanaryProbeError('health', `expected HTTP 200, got ${res.status}`, res.latencyMs);
  }
  const json = parseJsonBody('health', res.body, res.latencyMs, secret);
  if (json?.status !== 'healthy') {
    throw new CanaryProbeError('health', `expected status "healthy", got "${String(json?.status)}"`, res.latencyMs);
  }
  return { name: 'health', status: res.status, latencyMs: res.latencyMs };
}

async function probeFormats(config, secret) {
  const res = await timedRequest('formats', `${config.baseUrl}/api/formats`, { method: 'GET' }, config, secret);
  if (res.status !== HTTP_OK) {
    throw new CanaryProbeError('formats', `expected HTTP 200, got ${res.status}`, res.latencyMs);
  }
  const json = parseJsonBody('formats', res.body, res.latencyMs, secret);
  const count = Array.isArray(json?.formats) ? json.formats.length : 0;
  if (json?.success !== true || count < MIN_FORMAT_COUNT) {
    throw new CanaryProbeError(
      'formats',
      `expected success=true and >= ${MIN_FORMAT_COUNT} formats, got success=${String(json?.success)} count=${count}`,
      res.latencyMs
    );
  }
  return { name: 'formats', status: res.status, latencyMs: res.latencyMs, formatsCount: count };
}

async function probeHomepageCsp(config, secret) {
  const res = await timedRequest('homepage-csp', `${config.baseUrl}/`, { method: 'GET' }, config, secret);
  if (res.status !== HTTP_OK) {
    throw new CanaryProbeError('homepage-csp', `expected HTTP 200, got ${res.status}`, res.latencyMs);
  }
  const csp = res.headers.get('content-security-policy') ?? '';
  if (!csp.includes('nonce-')) {
    throw new CanaryProbeError('homepage-csp', 'missing per-request nonce in Content-Security-Policy header', res.latencyMs);
  }
  const html = res.body.toString('utf8');
  if (!/<html\b/i.test(html)) {
    throw new CanaryProbeError('homepage-csp', 'response body does not look like an HTML document', res.latencyMs);
  }
  return { name: 'homepage-csp', status: res.status, latencyMs: res.latencyMs };
}

async function probeConvertRouteGuard(config, secret) {
  const { body, contentType } = buildMultipartBody(
    { filename: 'canary.ppm', contentType: 'image/x-portable-pixmap', bytes: PPM_1X1_BYTES },
    { targetFormat: 'png', options: 'not-json' }
  );
  const headers = {
    'content-type': contentType,
    'content-length': String(body.length),
  };
  if (config.mode === 'public') {
    headers.origin = new URL(config.baseUrl).origin;
  }
  const res = await timedRequest(
    'convert-route-guard',
    `${config.baseUrl}/api/convert`,
    {
      method: 'POST',
      headers,
      body,
    },
    config,
    secret
  );
  if (res.status !== HTTP_BAD_REQUEST) {
    throw new CanaryProbeError('convert-route-guard', `expected HTTP 400, got ${res.status}`, res.latencyMs);
  }
  const json = parseJsonBody('convert-route-guard', res.body, res.latencyMs, secret);
  if (json?.code !== 'invalid_options') {
    throw new CanaryProbeError(
      'convert-route-guard',
      `expected refusal code "invalid_options", got "${String(json?.code)}"`,
      res.latencyMs
    );
  }
  return { name: 'convert-route-guard', status: res.status, latencyMs: res.latencyMs };
}

async function probeV1AuthFailClosed(config, secret) {
  const { body, contentType } = buildMultipartBody(
    { filename: 'canary.ppm', contentType: 'image/x-portable-pixmap', bytes: PPM_1X1_BYTES },
    { targetFormat: 'png' }
  );
  const res = await timedRequest(
    'v1-auth-fail-closed',
    `${config.baseUrl}/api/v1/convert`,
    {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'content-length': String(body.length),
      },
      body,
    },
    config,
    secret
  );
  if (res.status !== HTTP_UNAUTHORIZED) {
    throw new CanaryProbeError('v1-auth-fail-closed', `expected HTTP 401 without API key, got ${res.status}`, res.latencyMs);
  }
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.includes('application/problem+json')) {
    throw new CanaryProbeError(
      'v1-auth-fail-closed',
      `expected application/problem+json content-type, got "${ct}"`,
      res.latencyMs
    );
  }
  return { name: 'v1-auth-fail-closed', status: res.status, latencyMs: res.latencyMs };
}

async function probeInternalConversionBoundary(config, secret) {
  const probeName = config.mode === 'public' ? 'internal-probe-isolated' : 'internal-smoke-conversion';
  const res = await timedRequest(
    probeName,
    `${config.baseUrl}/api/health/conversion`,
    { method: 'GET' },
    config,
    secret
  );
  if (config.mode === 'public') {
    if (res.status !== HTTP_NOT_FOUND) {
      throw new CanaryProbeError(
        probeName,
        `expected HTTP 404 for internal smoke probe on public origin, got ${res.status}`,
        res.latencyMs
      );
    }
    return { name: probeName, status: res.status, latencyMs: res.latencyMs };
  }

  if (res.status !== HTTP_OK) {
    throw new CanaryProbeError(probeName, `expected HTTP 200, got ${res.status}`, res.latencyMs);
  }
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.includes('image/png')) {
    throw new CanaryProbeError(probeName, `expected image/png content-type, got "${ct}"`, res.latencyMs);
  }
  assertPng1x1(probeName, res.body, res.latencyMs);
  return { name: probeName, status: res.status, latencyMs: res.latencyMs, bytes: res.body.length };
}

async function probeAuthenticatedCsvToJson(config, secret) {
  const { body, contentType } = buildMultipartBody(
    { filename: 'canary.csv', contentType: 'text/csv', bytes: CANARY_CSV_BYTES },
    { targetFormat: 'json' }
  );
  const res = await timedRequest(
    'authenticated-csv-to-json',
    `${config.baseUrl}/api/v1/convert`,
    {
      method: 'POST',
      headers: {
        'x-api-key': secret,
        accept: 'application/octet-stream',
        'content-type': contentType,
        'content-length': String(body.length),
      },
      body,
    },
    config,
    secret
  );
  if (res.status !== HTTP_OK) {
    const snippet = scrubSecret(res.body.toString('utf8').slice(0, 120), secret);
    throw new CanaryProbeError(
      'authenticated-csv-to-json',
      `expected HTTP 200, got ${res.status}: ${snippet}`,
      res.latencyMs
    );
  }
  const parsed = parseJsonBody('authenticated-csv-to-json', res.body, res.latencyMs, secret);
  if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.name !== 'canary' || String(parsed[0]?.value) !== '42') {
    throw new CanaryProbeError(
      'authenticated-csv-to-json',
      `unexpected converted JSON payload: ${scrubSecret(JSON.stringify(parsed).slice(0, 120), secret)}`,
      res.latencyMs
    );
  }
  return { name: 'authenticated-csv-to-json', status: res.status, latencyMs: res.latencyMs };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeAttempt(config, secret) {
  const results = [];
  results.push(await probeHealth(config, secret));
  results.push(await probeFormats(config, secret));
  if (config.mode === 'public') {
    results.push(await probeHomepageCsp(config, secret));
  }
  results.push(await probeConvertRouteGuard(config, secret));
  results.push(await probeV1AuthFailClosed(config, secret));
  results.push(await probeInternalConversionBoundary(config, secret));
  if (secret) {
    results.push(await probeAuthenticatedCsvToJson(config, secret));
  }
  return results;
}

export async function runCanaryProbes(rawOptions, env = process.env) {
  const config = {
    mode: DEFAULT_MODE,
    retries: DEFAULT_RETRIES,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
    timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    apiKeyEnv: '',
    allowHttp: false,
    json: false,
    ...rawOptions,
  };
  let secret = '';
  if (config.apiKeyEnv) {
    secret = String(env[config.apiKeyEnv] ?? '').trim();
    if (!secret) {
      throw new CanaryUsageError(`--api-key-env ${config.apiKeyEnv} is unset or empty`);
    }
  }
  let lastError = null;

  for (let attempt = 1; attempt <= config.retries; attempt += 1) {
    try {
      const checks = await executeAttempt(config, secret);
      return {
        ok: true,
        mode: config.mode,
        attempt,
        authenticatedChecked: Boolean(secret),
        checks,
      };
    } catch (err) {
      lastError = err;
      if (attempt < config.retries && config.retryDelayMs > 0) {
        await sleep(config.retryDelayMs);
      }
    }
  }

  const rawMsg = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(scrubSecret(rawMsg, secret));
}

async function runCli(argv) {
  const options = parseCanaryArgs(argv);
  const summary = await runCanaryProbes(options, process.env);
  if (options.json) {
    console.log(JSON.stringify(summary));
  } else {
    const details = summary.checks.map((c) => `${c.name}=${c.status}(${c.latencyMs}ms)`).join(' ');
    console.log(
      `[canary] PASS mode=${summary.mode} attempt=${summary.attempt}/${options.retries} auth=${summary.authenticatedChecked} ${details}`
    );
  }
  return EXIT_OK;
}

const isEntrypoint = Boolean(process.argv[1]) && node_url.fileURLToPath(import.meta.url) === node_path.resolve(process.argv[1]);
if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      if (err instanceof CanaryUsageError) {
        console.error(`CanaryUsageError: ${err.message}`);
        process.exitCode = EXIT_USAGE_ERROR;
        return;
      }
      console.error(`[canary] FAIL ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = EXIT_CANARY_FAILED;
    });
}
