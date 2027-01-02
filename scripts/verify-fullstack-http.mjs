import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const DEFAULT_CLIENT_IP = '198.51.100.10';
const DEFAULT_ORIGIN = 'http://127.0.0.1:3000';
const DEFAULT_POLL_ATTEMPTS = 60;
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MIN_FORMAT_COUNT = 300;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, crcInput, crc]);
}

/** Builds a minimal valid RGB PNG buffer without external native image dependencies. */
export function makeValidPngBuffer(width = 16, height = 16) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = (x * 16) & 0xff;
      raw[px + 1] = (y * 16) & 0xff;
      raw[px + 2] = 180;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function assertPngBytes(bytes, label) {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert(bytes.length >= PNG_SIG.length, `${label}: expected PNG output >= 8 bytes, got ${bytes.length}`);
  assert(bytes.subarray(0, PNG_SIG.length).equals(PNG_SIG), `${label}: missing PNG signature`);
}

function assertWebpBytes(bytes, label) {
  assert(bytes.length >= 12, `${label}: expected WebP output >= 12 bytes, got ${bytes.length}`);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF', `${label}: missing RIFF signature`);
  assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP', `${label}: missing WEBP signature`);
}

function assertJpegBytes(bytes, label) {
  assert(bytes.length >= 4, `${label}: expected JPEG output >= 4 bytes, got ${bytes.length}`);
  assert.equal(bytes[0], 0xff, `${label}: missing JPEG SOI byte 0`);
  assert.equal(bytes[1], 0xd8, `${label}: missing JPEG SOI byte 1`);
  assert.equal(bytes[2], 0xff, `${label}: missing JPEG marker prefix`);
}

function buildConvertForm(bytes, filename, mimeType, targetFormat, extraFields = {}) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType }), filename);
  form.append('targetFormat', targetFormat);
  for (const [key, value] of Object.entries(extraFields)) {
    form.append(key, value);
  }
  return form;
}

function parseRemainingQuota(response, label) {
  const raw = response.headers.get('ratelimit-remaining');
  assert(raw !== null && raw !== '', `${label}: missing RateLimit-Remaining header`);
  const parsed = Number(raw);
  assert(Number.isSafeInteger(parsed), `${label}: invalid RateLimit-Remaining "${raw}"`);
  return parsed;
}

async function timedFetch(url, init = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkPublicEndpoints(base, commonHeaders, origin) {
  const healthRes = await timedFetch(`${base}/api/health`, { headers: commonHeaders });
  assert.equal(healthRes.status, 200, `GET /api/health returned ${healthRes.status}`);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'healthy', `GET /api/health unexpected body: ${JSON.stringify(healthJson)}`);

  // Loopback deploy smoke probe: verifies queue-only webslim dispatches PPM->PNG to a live sandboxed worker,
  // and that externally forwarded requests to /api/health/conversion are refused with 404.
  const smokeRes = await timedFetch(`${base}/api/health/conversion`);
  assert.equal(smokeRes.status, 200, `GET /api/health/conversion (loopback) returned ${smokeRes.status}`);
  const smokePng = Buffer.from(await smokeRes.arrayBuffer());
  assertPngBytes(smokePng, 'GET /api/health/conversion');
  const forwardedSmokeRes = await timedFetch(`${base}/api/health/conversion`, { headers: commonHeaders });
  assert.equal(
    forwardedSmokeRes.status,
    404,
    `GET /api/health/conversion with x-forwarded-for returned ${forwardedSmokeRes.status}, expected 404`
  );

  const formatsRes = await timedFetch(`${base}/api/formats`, { headers: commonHeaders });
  assert.equal(formatsRes.status, 200, `GET /api/formats returned ${formatsRes.status}`);
  const formatsJson = await formatsRes.json();
  assert.equal(formatsJson.success, true, 'GET /api/formats success must be true');
  assert(Array.isArray(formatsJson.formats) && formatsJson.formats.length >= MIN_FORMAT_COUNT, 'GET /api/formats must list at least 300 formats');

  const homeRes = await timedFetch(`${base}/`, { headers: commonHeaders });
  assert.equal(homeRes.status, 200, `GET / returned ${homeRes.status}`);
  const csp = homeRes.headers.get('content-security-policy') || '';
  assert(csp.includes('nonce-'), `GET / missing nonce in Content-Security-Policy: ${csp}`);

  const notFoundRes = await timedFetch(`${base}/definitely-nonexistent-fullstack-probe`, { headers: commonHeaders });
  assert.equal(notFoundRes.status, 404, `GET missing path returned ${notFoundRes.status}`);
  const robotsHeader = notFoundRes.headers.get('x-robots-tag') || '';
  const notFoundHtml = await notFoundRes.text();
  assert(
    /\bnoindex\b/i.test(robotsHeader) || /\bnoindex\b/i.test(notFoundHtml),
    '404 page must advertise noindex'
  );

  const billingRes = await timedFetch(`${base}/api/billing/status`, { headers: commonHeaders });
  assert.equal(billingRes.status, 200, `GET /api/billing/status returned ${billingRes.status}`);
  const billingJson = await billingRes.json();
  if (billingJson.enabled === false) {
    const pricingRes = await timedFetch(`${base}/pricing`, { headers: commonHeaders });
    assert.equal(pricingRes.status, 404, `GET /pricing when billing disabled returned ${pricingRes.status}, expected 404`);
  }

  const validPng = makeValidPngBuffer();
  const syncConvertRes = await timedFetch(`${base}/api/convert`, {
    method: 'POST',
    headers: { ...commonHeaders, origin },
    body: buildConvertForm(validPng, 'probe.png', 'image/png', 'webp'),
  });
  assert.equal(syncConvertRes.status, 200, `POST /api/convert PNG->WebP returned ${syncConvertRes.status}`);
  const syncWebp = Buffer.from(await syncConvertRes.arrayBuffer());
  assertWebpBytes(syncWebp, 'POST /api/convert');

  const badOptionsRes = await timedFetch(`${base}/api/convert`, {
    method: 'POST',
    headers: { ...commonHeaders, origin },
    body: buildConvertForm(validPng, 'probe.png', 'image/png', 'webp', { options: '{not-valid-json' }),
  });
  assert.equal(badOptionsRes.status, 400, `POST /api/convert invalid options returned ${badOptionsRes.status}, expected 400`);

  const unauthRes = await timedFetch(`${base}/api/v1/convert`, {
    method: 'POST',
    headers: commonHeaders,
    body: buildConvertForm(validPng, 'probe.png', 'image/png', 'jpg'),
  });
  assert.equal(unauthRes.status, 401, `POST /api/v1/convert without API key returned ${unauthRes.status}`);

  return validPng;
}

async function readQuotaMode(base, apiHeaders) {
  const res = await timedFetch(`${base}/api/keys/usage`, { headers: apiHeaders });
  assert.equal(res.status, 200, `GET /api/keys/usage returned ${res.status}`);
  const body = await res.json();
  return { unlimited: body?.usage?.unlimited === true };
}

async function readQuota(base, apiHeaders, label) {
  const res = await timedFetch(`${base}/api/v1/jobs?limit=1`, { headers: apiHeaders });
  assert.equal(res.status, 200, `${label}: GET /api/v1/jobs returned ${res.status}`);
  return parseRemainingQuota(res, label);
}

async function pollJobUntilTerminal(base, jobId, apiHeaders, pollAttempts, pollIntervalMs) {
  const statusUrl = new URL(`/api/v1/jobs/${encodeURIComponent(jobId)}`, `${base}/`).toString();
  for (let i = 0; i < pollAttempts; i += 1) {
    const res = await timedFetch(statusUrl, { headers: apiHeaders });
    assert.equal(res.status, 200, `GET ${statusUrl} returned ${res.status}`);
    const body = await res.json();
    if (body.status === 'completed' || body.status === 'failed' || body.status === 'cancelled') {
      return body;
    }
    await delay(pollIntervalMs);
  }
  throw new Error(`Job ${jobId} did not finish within ${pollAttempts} poll attempts`);
}

async function checkAuthenticatedApiFlows(base, commonHeaders, apiKey, validPng, pollAttempts, pollIntervalMs) {
  const apiHeaders = { ...commonHeaders, 'x-api-key': apiKey };

  const nonMultipartRes = await timedFetch(`${base}/api/v1/convert`, {
    method: 'POST',
    headers: { ...apiHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ targetFormat: 'jpg' }),
  });
  assert(
    nonMultipartRes.status >= 400 && nonMultipartRes.status < 500,
    `POST /api/v1/convert non-multipart returned ${nonMultipartRes.status}, expected 4xx`
  );

  const { unlimited } = await readQuotaMode(base, apiHeaders);
  let beforeSyncQuota = 0;
  if (unlimited) {
    const jobsRes = await timedFetch(`${base}/api/v1/jobs?limit=1`, { headers: apiHeaders });
    assert.equal(jobsRes.status, 200, `before POST /api/v1/convert: GET /api/v1/jobs returned ${jobsRes.status}`);
    assert.equal(
      jobsRes.headers.get('ratelimit-remaining'),
      null,
      'unlimited free mode must omit RateLimit-Remaining header'
    );
  } else {
    beforeSyncQuota = await readQuota(base, apiHeaders, 'before POST /api/v1/convert');
  }

  const syncV1Res = await timedFetch(`${base}/api/v1/convert`, {
    method: 'POST',
    headers: { ...apiHeaders, accept: 'application/octet-stream' },
    body: buildConvertForm(validPng, 'probe.png', 'image/png', 'jpg'),
  });
  assert.equal(syncV1Res.status, 200, `POST /api/v1/convert PNG->JPG returned ${syncV1Res.status}`);
  const syncJpg = Buffer.from(await syncV1Res.arrayBuffer());
  assertJpegBytes(syncJpg, 'POST /api/v1/convert');

  let afterSyncQuota = 0;
  if (!unlimited) {
    afterSyncQuota = await readQuota(base, apiHeaders, 'after POST /api/v1/convert');
    assert.equal(
      afterSyncQuota,
      beforeSyncQuota - 1,
      `expected quota to decrease by 1 after sync v1 convert (${beforeSyncQuota} -> ${afterSyncQuota})`
    );
  }

  const asyncSubmitRes = await timedFetch(`${base}/api/v1/jobs`, {
    method: 'POST',
    headers: apiHeaders,
    body: buildConvertForm(validPng, 'async-probe.png', 'image/png', 'jpg'),
  });
  assert.equal(asyncSubmitRes.status, 202, `POST /api/v1/jobs returned ${asyncSubmitRes.status}`);
  const asyncAccepted = await asyncSubmitRes.json();
  assert(typeof asyncAccepted.jobId === 'string' && asyncAccepted.jobId.length > 0, 'POST /api/v1/jobs missing jobId');

  const completed = await pollJobUntilTerminal(base, asyncAccepted.jobId, apiHeaders, pollAttempts, pollIntervalMs);
  assert.equal(completed.status, 'completed', `async job ended in "${completed.status}" (${completed.failedReason || 'no detail'})`);
  const downloadPath = completed.result?.downloadUrl;
  assert(typeof downloadPath === 'string' && downloadPath.startsWith('/'), `missing result.downloadUrl on completed job ${asyncAccepted.jobId}`);

  const downloadRes = await timedFetch(new URL(downloadPath, `${base}/`).toString(), { headers: apiHeaders });
  assert.equal(downloadRes.status, 200, `GET ${downloadPath} returned ${downloadRes.status}`);
  const asyncJpg = Buffer.from(await downloadRes.arrayBuffer());
  assertJpegBytes(asyncJpg, 'GET /api/storage/file (async job output)');

  let afterAsyncQuota = 0;
  if (!unlimited) {
    afterAsyncQuota = await readQuota(base, apiHeaders, 'after completed async POST /api/v1/jobs');
    assert.equal(
      afterAsyncQuota,
      afterSyncQuota - 1,
      `expected quota to decrease by 1 after async v1 job (${afterSyncQuota} -> ${afterAsyncQuota})`
    );
  }

  const corruptRes = await timedFetch(`${base}/api/v1/jobs`, {
    method: 'POST',
    headers: apiHeaders,
    body: buildConvertForm(Buffer.from('not-a-valid-png-payload'), 'corrupt.png', 'image/png', 'jpg'),
  });
  if (corruptRes.status === 202) {
    const badJob = await corruptRes.json();
    assert(typeof badJob.jobId === 'string' && badJob.jobId.length > 0, 'corrupt async job missing jobId');
    const badDone = await pollJobUntilTerminal(base, badJob.jobId, apiHeaders, pollAttempts, pollIntervalMs);
    assert.equal(badDone.status, 'failed', `expected corrupt PNG job to fail, got "${badDone.status}"`);
  } else {
    assert(
      corruptRes.status >= 400 && corruptRes.status < 500,
      `corrupt POST /api/v1/jobs returned ${corruptRes.status}, expected 4xx or 202->failed`
    );
  }

  if (!unlimited) {
    const afterFailedQuota = await readQuota(base, apiHeaders, 'after failed corrupt POST /api/v1/jobs');
    assert.equal(
      afterFailedQuota,
      afterAsyncQuota,
      `expected quota not to decrease on failed corrupt input (${afterAsyncQuota} -> ${afterFailedQuota})`
    );
  }
}

/**
 * Runs black-box HTTP integration checks against a live web + worker + Redis stack.
 * Throws an assertion error if any endpoint, conversion, queue transition, or quota invariant fails.
 */
export async function runFullstackChecks({
  baseUrl,
  apiKey = '',
  origin = DEFAULT_ORIGIN,
  clientIp = DEFAULT_CLIENT_IP,
  pollAttempts = DEFAULT_POLL_ATTEMPTS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  if (!baseUrl) {
    throw new Error('baseUrl is required');
  }
  const base = baseUrl.replace(/\/+$/, '');
  const commonHeaders = { 'x-forwarded-for': clientIp };
  const validPng = await checkPublicEndpoints(base, commonHeaders, origin);
  if (apiKey) {
    await checkAuthenticatedApiFlows(base, commonHeaders, apiKey, validPng, pollAttempts, pollIntervalMs);
  }
  return { ok: true, authenticatedChecked: Boolean(apiKey) };
}

async function runCli() {
  const baseUrl = process.argv[2];
  if (!baseUrl) {
    console.error('usage: verify-fullstack-http.mjs <base-url>');
    process.exit(2);
  }
  const pollAttempts = Number(process.env.FULLSTACK_POLL_ATTEMPTS || DEFAULT_POLL_ATTEMPTS);
  const pollIntervalMs = Number(process.env.FULLSTACK_POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS);
  const summary = await runFullstackChecks({
    baseUrl,
    apiKey: process.env.FULLSTACK_API_KEY || '',
    origin: process.env.FULLSTACK_ORIGIN || DEFAULT_ORIGIN,
    clientIp: process.env.FULLSTACK_CLIENT_IP || DEFAULT_CLIENT_IP,
    pollAttempts,
    pollIntervalMs,
  });
  console.log(
    `fullstack http check passed (authenticated=${summary.authenticatedChecked})`
  );
}

const isEntrypoint = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isEntrypoint) {
  runCli().catch((err) => {
    console.error(`fullstack http check failed: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exit(1);
  });
}
