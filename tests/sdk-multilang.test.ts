import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifySignedUrlSignature } from '../src/lib/signed-urls/verify';
import { skipUnless } from './helpers/strict-skip';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const SDK_ROOT = path.join(ROOT, 'sdk');
const API_KEY = 'ec_live_multilang_sdk_test_key_01';

function hasCommand(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const HAS_JAVA = hasCommand('javac', ['-version']) && hasCommand('java', ['-version']);
const HAS_RUBY = hasCommand('ruby', ['-v']);
const HAS_GO = hasCommand('go', ['version']);
const HAS_PHP = hasCommand('php', ['-v']);
const HAS_DOTNET = hasCommand('dotnet', ['--version']);

function findMissingSdkRuntimes(availability: Record<string, boolean>): string[] {
  return Object.entries(availability)
    .filter(([, available]) => !available)
    .map(([name]) => name);
}

function assertRequiredSdkRuntimesOnCi(
  availability: Record<string, boolean>,
  env: Record<string, string | undefined> = process.env,
): void {
  if (env.CI !== 'true' && env.CI !== '1') return;
  const missing = findMissingSdkRuntimes(availability);
  if (missing.length > 0) {
    throw new Error(
      `CI requires all multi-language SDK runtimes for tests/sdk-multilang.test.ts without silent skips; missing: ${missing.join(', ')}`,
    );
  }
}

assertRequiredSdkRuntimesOnCi({
  'javac and java': HAS_JAVA,
  ruby: HAS_RUBY,
  go: HAS_GO,
  php: HAS_PHP,
  dotnet: HAS_DOTNET,
});

interface StubRecorder {
  sameOriginDownloadAuths: Array<string | undefined>;
  foreignDownloadAuths: Array<string | undefined>;
  presignedPutAuths: Array<string | undefined>;
  presignedPutContentTypes: Array<string | undefined>;
  presignedParts: number[];
  multipartChunks: string[];
  tusOffsets: number[];
  uploadedConvertBodies: string[];
  graphJobPayloads: Array<Record<string, unknown>>;
  seenPaths: string[];
  polls: Record<string, number>;
  waitServerCalls: number;
}

function createRecorder(): StubRecorder {
  return {
    sameOriginDownloadAuths: [],
    foreignDownloadAuths: [],
    presignedPutAuths: [],
    presignedPutContentTypes: [],
    presignedParts: [],
    multipartChunks: [],
    tusOffsets: [],
    uploadedConvertBodies: [],
    graphJobPayloads: [],
    seenPaths: [],
    polls: {},
    waitServerCalls: 0,
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function createApiRouter(rec: StubRecorder, getForeignOrigin: () => string): http.RequestListener {
  return (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      rec.seenPaths.push(`${method} ${url.pathname}`);

      if (method === 'POST' && url.pathname === '/api/v1/convert') {
        rec.uploadedConvertBodies.push(rawBody.toString('utf8'));
        if (req.headers.prefer === 'respond-async') {
          return sendJson(res, 202, { jobId: 'job_202', statusUrl: '/api/v1/jobs/job_202' });
        }
        if (url.searchParams.get('raw') === 'true') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(Buffer.from('RAW-RESULT-BYTES'));
          return;
        }
        return sendJson(res, 200, {
          success: true,
          fileId: 'file_sync_1',
          targetFormat: 'json',
          idem: req.headers['idempotency-key'] ?? null,
        });
      }

      if (method === 'POST' && url.pathname === '/api/v1/jobs') {
        const ct = req.headers['content-type'] ?? '';
        if (ct.includes('application/json')) {
          const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
          if (parsed.sourceUrl) {
            return sendJson(res, 202, { jobId: 'job_url_1', statusUrl: '/api/v1/jobs/job_url_1' });
          }
          rec.graphJobPayloads.push(parsed);
          if (parsed.tasks) {
            return sendJson(res, 202, { jobId: 'job_tasks_1', statusUrl: '/api/v1/jobs/job_tasks_1' });
          }
          return sendJson(res, 202, { jobId: 'job_graph_1', statusUrl: '/api/v1/jobs/job_graph_1' });
        }
        return sendJson(res, 202, { jobId: 'job_poll_1', statusUrl: '/api/v1/jobs/job_poll_1' });
      }

      if (method === 'GET' && url.pathname === '/api/v1/jobs') {
        return sendJson(res, 200, {
          jobs: [{ jobId: 'job_poll_1', status: 'completed' }],
          count: 1,
          tag: url.searchParams.get('tag'),
          cursor: url.searchParams.get('cursor'),
          status: url.searchParams.get('status'),
          limit: url.searchParams.get('limit'),
        });
      }

      if (method === 'GET' && url.pathname === '/api/v1/jobs/job_poll_1') {
        rec.polls.job_poll_1 = (rec.polls.job_poll_1 ?? 0) + 1;
        if (rec.polls.job_poll_1 < 2) {
          return sendJson(res, 200, { jobId: 'job_poll_1', status: 'active' });
        }
        return sendJson(res, 200, {
          jobId: 'job_poll_1',
          status: 'completed',
          result: { downloadUrl: '/api/storage/file/same-origin.bin' },
        });
      }

      if (method === 'GET' && url.pathname === '/api/v1/jobs/job_slow') {
        return sendJson(res, 200, { jobId: 'job_slow', status: 'active' });
      }

      if (method === 'GET' && url.pathname === '/api/v1/jobs/job_poll_1/wait') {
        rec.waitServerCalls += 1;
        if (rec.waitServerCalls === 1) {
          return sendJson(res, 202, { jobId: 'job_poll_1', status: 'active', timedOut: true });
        }
        return sendJson(res, 200, { jobId: 'job_poll_1', status: 'completed' });
      }

      if (method === 'DELETE' && url.pathname === '/api/v1/jobs/job_poll_1') {
        return sendJson(res, 200, { jobId: 'job_poll_1', status: 'cancelled' });
      }

      if (method === 'GET' && url.pathname === '/api/storage/file/same-origin.bin') {
        rec.sameOriginDownloadAuths.push(req.headers.authorization);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from('SAME-ORIGIN-DATA'));
        return;
      }

      if (method === 'POST' && url.pathname === '/api/v1/webhooks/secrets/rotate') {
        return sendJson(res, 200, { success: true, secret: 'whsec_rotated_1', graceSeconds: 3600 });
      }

      // TUS 1.0 resumable upload (normal + non-advancing malicious offset test)
      if (method === 'POST' && url.pathname === '/api/v1/uploads' && url.searchParams.get('action') === 'presign') {
        const parsed = JSON.parse(rawBody.toString('utf8')) as { partNumber: number };
        rec.presignedParts.push(parsed.partNumber);
        return sendJson(res, 200, { url: `${getForeignOrigin()}/mp-part/${parsed.partNumber}` });
      }

      if (method === 'POST' && url.pathname === '/api/v1/uploads') {
        const meta = String(req.headers['upload-metadata'] ?? '');
        const isStuck = meta.includes(Buffer.from('stuck.bin').toString('base64'));
        const isBadOffset = meta.includes(Buffer.from('bad-offset.bin').toString('base64'));
        const id = isStuck ? 'tus_stuck' : isBadOffset ? 'tus_bad_offset' : 'tus_ok';
        res.writeHead(201, {
          Location: `/api/v1/uploads/${id}`,
          'Tus-Resumable': '1.0.0',
        });
        res.end();
        return;
      }

      if (method === 'PATCH' && url.pathname === '/api/v1/uploads/tus_ok') {
        const off = Number.parseInt(String(req.headers['upload-offset'] ?? '0'), 10);
        rec.tusOffsets.push(off);
        const next = off + rawBody.length;
        const headers: Record<string, string> = {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(next),
        };
        if (next >= 9) {
          headers['EasyConvert-Storage-Key'] = 'uploads/tus_ok/doc.pdf';
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      if (method === 'PATCH' && url.pathname === '/api/v1/uploads/tus_stuck') {
        res.writeHead(204, {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(req.headers['upload-offset'] ?? '0'),
        });
        res.end();
        return;
      }

      if (method === 'PATCH' && url.pathname === '/api/v1/uploads/tus_bad_offset') {
        res.writeHead(204, {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '+4',
        });
        res.end();
        return;
      }

      // Direct multipart upload (valid paginated + expired presign + invalid bounds + huge partSize scenarios)
      if (method === 'POST' && url.pathname === '/api/v1/uploads/direct') {
        const parsed = JSON.parse(rawBody.toString('utf8')) as { filename?: string };
        if (parsed.filename === 'too-many.bin') {
          return sendJson(res, 200, { uploadId: 'mp_huge', key: 'k', partSize: 4, totalParts: 10_001, parts: [] });
        }
        if (parsed.filename === 'large-partsize.bin') {
          return sendJson(res, 200, {
            uploadId: 'mp_large_ps',
            key: 'uploads/mp_large_ps/file.bin',
            partSize: 1_073_741_824,
            totalParts: 3,
            parts: [
              { partNumber: 1, uploadUrl: `${getForeignOrigin()}/mp-large/1` },
              { partNumber: 2, uploadUrl: `${getForeignOrigin()}/mp-large/2` },
              { partNumber: 3, uploadUrl: `${getForeignOrigin()}/mp-large/3` },
            ],
          });
        }
        if (parsed.filename === 'dup-part.bin') {
          return sendJson(res, 200, {
            uploadId: 'mp_dup',
            key: 'k',
            partSize: 2,
            totalParts: 2,
            parts: [
              { partNumber: 1, uploadUrl: `${getForeignOrigin()}/mp-part/1` },
              { partNumber: 1, uploadUrl: `${getForeignOrigin()}/mp-part/1b` },
            ],
          });
        }
        if (parsed.filename === 'gap-part.bin') {
          return sendJson(res, 200, {
            uploadId: 'mp_gap',
            key: 'k',
            partSize: 2,
            parts: [
              { partNumber: 1, uploadUrl: `${getForeignOrigin()}/mp-part/1` },
              { partNumber: 3, uploadUrl: `${getForeignOrigin()}/mp-part/3` },
            ],
          });
        }
        return sendJson(res, 200, {
          uploadId: 'mp_ok_1',
          key: 'uploads/mp_ok_1/file.bin',
          partSize: 4,
          totalParts: 3,
          parts: [
            { partNumber: 1, uploadUrl: `${getForeignOrigin()}/mp-part/1`, expiresAt: Date.now() + 900_000 },
            // Expired part 2 forces action=presign refresh; missing part 3 forces paginated presign
            { partNumber: 2, uploadUrl: `${getForeignOrigin()}/mp-stale/2`, expiresAt: Date.now() - 5_000 },
          ],
        });
      }

      if (method === 'POST' && url.pathname === '/api/v1/uploads/direct/complete') {
        return sendJson(res, 200, { storageKey: 'uploads/mp_ok_1/final.bin' });
      }

      if (method === 'POST' && url.pathname === '/api/v1/archives/inspect') {
        return sendJson(res, 200, { format: 'zip', entries: [{ path: 'a.txt', size: 3 }] });
      }

      if (url.pathname === '/api/v1/storage/credentials') {
        return sendJson(res, method === 'POST' ? 201 : 200, method === 'POST' ? { credentialRef: 'cred_1', providerType: 's3' } : { credentials: [{ credentialRef: 'cred_1' }] });
      }
      if (method === 'DELETE' && url.pathname === '/api/v1/storage/credentials/cred_1') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (url.pathname === '/api/v1/presets') {
        return sendJson(res, method === 'POST' ? 201 : 200, method === 'POST' ? { preset: { id: 'pre_1' } } : { presets: [{ id: 'pre_1' }] });
      }
      if (url.pathname === '/api/v1/presets/pre_1') {
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        return sendJson(res, 200, { id: 'pre_1', method });
      }

      if (url.pathname === '/api/v1/watched-sources') {
        return sendJson(res, method === 'POST' ? 201 : 200, method === 'POST' ? { watchedSource: { id: 'ws_1' } } : { watchedSources: [{ id: 'ws_1' }] });
      }
      if (url.pathname === '/api/v1/watched-sources/ws_1') {
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        return sendJson(res, 200, { id: 'ws_1', method });
      }
      if (method === 'POST' && url.pathname === '/api/v1/watched-sources/ws_1/poll') {
        return sendJson(res, 200, { polled: true });
      }

      if (url.pathname === '/api/v1/signed-urls') {
        return sendJson(res, method === 'POST' ? 201 : 200, method === 'POST' ? { signedUrl: { id: 'su_1' }, signingSecret: 'sec_1' } : { signedUrls: [{ id: 'su_1' }] });
      }
      if (method === 'DELETE' && url.pathname === '/api/v1/signed-urls/su_1') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (url.pathname === '/api/v1/sandbox/hashes') {
        return sendJson(res, method === 'POST' ? 201 : 200, method === 'POST' ? { entry: { hash: 'd41d8cd98f00b204e9800998ecf8427e' } } : { hashes: [] });
      }
      if (method === 'DELETE' && url.pathname.startsWith('/api/v1/sandbox/hashes/')) {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/ocr/languages') {
        return sendJson(res, 200, { languages: [{ code: 'eng' }, { code: 'kor' }] });
      }

      if (method === 'GET' && url.pathname === '/api/formats') {
        return sendJson(res, 200, { pairs: [{ source: url.searchParams.get('source'), target: url.searchParams.get('target') }] });
      }

      if (method === 'GET' && url.pathname === '/api/keys/usage') {
        return sendJson(res, 200, { creditsRemaining: 420, plan: 'pro', windowLimit: 1000 });
      }

      if (method === 'GET' && url.pathname === '/api/webhooks/dlq') {
        return sendJson(res, 200, {
          entries: [{ id: 'dlq_1', event: 'job.completed' }],
          total: 1,
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
        });
      }

      if (method === 'GET' && url.pathname === '/api/webhooks/dlq/dlq_1') {
        return sendJson(res, 200, { entry: { id: 'dlq_1', attempts: 3 } });
      }

      if (method === 'POST' && url.pathname === '/api/webhooks/dlq/dlq_1/replay') {
        return sendJson(res, 200, { replayed: true, id: 'dlq_1' });
      }

      if (method === 'DELETE' && url.pathname === '/api/webhooks/dlq/dlq_1') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'DELETE' && url.pathname === '/api/webhooks/dlq') {
        return sendJson(res, 200, { deleted: 2 });
      }

      if (method === 'GET' && url.pathname === '/api/v1/jobs/rate_limited') {
        return sendJson(res, 429, {
          type: 'https://convert.aquilaxk.site/api-docs/errors#rate-limited',
          title: 'Too Many Requests',
          status: 429,
          detail: 'Rate limit exceeded',
        }, { 'content-type': 'application/problem+json' });
      }

      return sendJson(res, 404, {
        type: 'about:blank',
        title: 'Not Found',
        status: 404,
        detail: 'No such resource',
      }, { 'content-type': 'application/problem+json' });
    });
  };
}

describe('Official multi-language SDKs (Go, PHP, Java, Ruby, .NET)', () => {
  let apiServer: http.Server;
  let foreignServer: http.Server;
  let apiBaseUrl = '';
  let foreignBaseUrl = '';
  let rec: StubRecorder;

  beforeAll(async () => {
    rec = createRecorder();
    foreignServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if ((req.method ?? '').toUpperCase() === 'PUT') {
          rec.presignedPutAuths.push(req.headers.authorization);
          rec.presignedPutContentTypes.push(req.headers['content-type']);
          if (!(req.url ?? '').startsWith('/mp-large/')) {
            rec.multipartChunks.push(body.toString('utf8'));
          }
          const partNum = (req.url ?? '').split('/').pop() ?? '1';
          res.writeHead(200, { ETag: `"etag-${partNum}"` });
          res.end();
          return;
        }
        rec.foreignDownloadAuths.push(req.headers.authorization);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from('FOREIGN-ORIGIN-DATA'));
      });
    });
    await new Promise<void>((resolve) => foreignServer.listen(0, '127.0.0.1', resolve));
    foreignBaseUrl = `http://127.0.0.1:${(foreignServer.address() as AddressInfo).port}`;

    apiServer = http.createServer((req, res) => createApiRouter(rec, () => foreignBaseUrl)(req, res));
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    apiBaseUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => foreignServer.close(() => resolve()));
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  });

  it('ships valid manifests, READMEs, Apache-2.0 licenses, zero external dependencies, and full method parity across all 5 languages', () => {
    const sdkReadme = fs.readFileSync(path.join(SDK_ROOT, 'README.md'), 'utf8');
    expect(sdkReadme).toContain('sdk/go');
    expect(sdkReadme).toContain('all 7 language SDKs and the CLI');

    // Go
    const goMod = fs.readFileSync(path.join(SDK_ROOT, 'go', 'go.mod'), 'utf8');
    const goClient = fs.readFileSync(path.join(SDK_ROOT, 'go', 'client.go'), 'utf8')
      + fs.readFileSync(path.join(SDK_ROOT, 'go', 'uploads.go'), 'utf8')
      + fs.readFileSync(path.join(SDK_ROOT, 'go', 'crypto.go'), 'utf8');
    expect(goMod).toContain('module github.com/AquilaXk/filefairy/sdk/go');
    expect(goMod).not.toContain('require ');
    for (const sym of [
      'func NewClient(', 'func (c *Client) Convert(', 'func (c *Client) CreateJob(',
      'func (c *Client) CreateGraphJob(', 'func (c *Client) CreateNamedTasksJob(',
      'func (c *Client) GetJob(', 'func (c *Client) ListJobs(', 'func (c *Client) CancelJob(',
      'func (c *Client) WaitForJob(', 'func (c *Client) WaitForJobServer(',
      'func (c *Client) Download(', 'func (c *Client) DownloadStream(',
      'func (c *Client) RotateWebhookSecret(', 'func (c *Client) UploadTus(',
      'func (c *Client) UploadMultipart(', 'func (c *Client) InspectArchive(',
      'func (c *Client) CreateCredential(', 'func (c *Client) ListCredentials(', 'func (c *Client) DeleteCredential(',
      'func (c *Client) CreatePreset(', 'func (c *Client) ListPresets(', 'func (c *Client) GetPreset(',
      'func (c *Client) UpdatePreset(', 'func (c *Client) DeletePreset(',
      'func (c *Client) CreateWatchedSource(', 'func (c *Client) ListWatchedSources(', 'func (c *Client) GetWatchedSource(',
      'func (c *Client) UpdateWatchedSource(', 'func (c *Client) DeleteWatchedSource(', 'func (c *Client) PollWatchedSource(',
      'func (c *Client) ListSignedURLs(', 'func (c *Client) CreateSignedURL(', 'func (c *Client) DeleteSignedURL(',
      'func (c *Client) ListSandboxHashes(', 'func (c *Client) RegisterSandboxHash(', 'func (c *Client) DeleteSandboxHash(',
      'func (c *Client) ListOCRLanguages(', 'func (c *Client) ListFormats(',
      'func (c *Client) GetUsage(', 'func (c *Client) ListDLQEntries(', 'func (c *Client) GetDLQEntry(',
      'func (c *Client) ReplayDLQEntry(', 'func (c *Client) DeleteDLQEntry(', 'func (c *Client) ClearDLQ(',
      'func SignURL(', 'func VerifyWebhookSignature(', 'hmac.Equal', 'MaxMultipartParts',
    ]) {
      expect(goClient, `Go SDK missing ${sym}`).toContain(sym);
    }

    // PHP
    const composer = JSON.parse(fs.readFileSync(path.join(SDK_ROOT, 'php', 'composer.json'), 'utf8')) as {
      name: string;
      license: string;
      require: Record<string, string>;
    };
    expect(composer.name).toBe('filefairy/sdk');
    expect(composer.license).toBe('Apache-2.0');
    expect(Object.keys(composer.require).sort()).toEqual(['ext-curl', 'ext-hash', 'ext-json', 'php']);
    const phpClient = fs.readFileSync(path.join(SDK_ROOT, 'php', 'src', 'FileFairyClient.php'), 'utf8');
    for (const sym of [
      'function convert(', 'function createJob(', 'function createGraphJob(', 'function createNamedTasksJob(',
      'function getJob(', 'function listJobs(', 'function cancelJob(', 'function waitForJob(', 'function waitForJobServer(',
      'function download(', 'function downloadStream(', 'function rotateWebhookSecret(', 'function uploadTus(',
      'function uploadMultipart(', 'function inspectArchive(',
      'function createCredential(', 'function listCredentials(', 'function deleteCredential(',
      'function createPreset(', 'function listPresets(', 'function getPreset(', 'function updatePreset(', 'function deletePreset(',
      'function createWatchedSource(', 'function listWatchedSources(', 'function getWatchedSource(',
      'function updateWatchedSource(', 'function deleteWatchedSource(', 'function pollWatchedSource(',
      'function listSignedUrls(', 'function createSignedUrl(', 'function deleteSignedUrl(',
      'function listSandboxHashes(', 'function registerSandboxHash(', 'function deleteSandboxHash(',
      'function listOcrLanguages(', 'function listFormats(',
      'function getUsage(', 'function listDlqEntries(', 'function getDlqEntry(',
      'function replayDlqEntry(', 'function deleteDlqEntry(', 'function clearDlq(',
      'function signUrl(', 'function verifyWebhookSignature(', 'hash_equals(', 'MAX_MULTIPART_PARTS',
    ]) {
      expect(phpClient, `PHP SDK missing ${sym}`).toContain(sym);
    }

    // Java
    const pom = fs.readFileSync(path.join(SDK_ROOT, 'java', 'pom.xml'), 'utf8');
    expect(pom).toContain('<artifactId>filefairy-sdk</artifactId>');
    expect(pom).toContain('Apache License, Version 2.0');
    expect(pom).not.toContain('<dependencies>');
    const javaClient = fs.readFileSync(path.join(SDK_ROOT, 'java', 'src', 'main', 'java', 'io', 'filefairy', 'sdk', 'FileFairyClient.java'), 'utf8');
    for (const sym of [
      'getUsage(', 'listDlqEntries(', 'getDlqEntry(', 'replayDlqEntry(', 'deleteDlqEntry(', 'clearDlq(',
    ]) {
      expect(javaClient, `Java SDK missing ${sym}`).toContain(sym);
    }

    // Ruby
    const gemspec = fs.readFileSync(path.join(SDK_ROOT, 'ruby', 'filefairy-sdk.gemspec'), 'utf8');
    expect(gemspec).toContain('spec.name = "filefairy-sdk"');
    expect(gemspec).toContain('spec.license = "Apache-2.0"');
    expect(gemspec).not.toContain('add_dependency');
    expect(gemspec).not.toContain('add_runtime_dependency');
    const rubyClient = fs.readFileSync(path.join(SDK_ROOT, 'ruby', 'lib', 'filefairy', 'client.rb'), 'utf8');
    for (const sym of [
      'def get_usage', 'def list_dlq_entries(', 'def get_dlq_entry(',
      'def replay_dlq_entry(', 'def delete_dlq_entry(', 'def clear_dlq',
    ]) {
      expect(rubyClient, `Ruby SDK missing ${sym}`).toContain(sym);
    }

    // .NET
    const csproj = fs.readFileSync(path.join(SDK_ROOT, 'dotnet', 'FileFairy.Sdk.csproj'), 'utf8');
    expect(csproj).toContain('<PackageId>FileFairy.Sdk</PackageId>');
    expect(csproj).toContain('<PackageLicenseExpression>Apache-2.0</PackageLicenseExpression>');
    expect(csproj).not.toContain('<PackageReference');
    const csCode = fs.readFileSync(path.join(SDK_ROOT, 'dotnet', 'FileFairyClient.cs'), 'utf8')
      + fs.readFileSync(path.join(SDK_ROOT, 'dotnet', 'FileFairyUploads.cs'), 'utf8')
      + fs.readFileSync(path.join(SDK_ROOT, 'dotnet', 'FileFairyCrypto.cs'), 'utf8');
    for (const sym of [
      'ConvertAsync(', 'ConvertRawAsync(', 'CreateJobAsync(', 'CreateGraphJobAsync(', 'CreateNamedTasksJobAsync(',
      'GetJobAsync(', 'ListJobsAsync(', 'CancelJobAsync(', 'WaitForJobAsync(', 'WaitForJobServerAsync(',
      'DownloadAsync(', 'DownloadStreamAsync(', 'RotateWebhookSecretAsync(', 'UploadTusAsync(', 'UploadMultipartAsync(',
      'InspectArchiveAsync(', 'CreateCredentialAsync(', 'ListCredentialsAsync(', 'DeleteCredentialAsync(',
      'CreatePresetAsync(', 'ListPresetsAsync(', 'GetPresetAsync(', 'UpdatePresetAsync(', 'DeletePresetAsync(',
      'CreateWatchedSourceAsync(', 'ListWatchedSourcesAsync(', 'GetWatchedSourceAsync(',
      'UpdateWatchedSourceAsync(', 'DeleteWatchedSourceAsync(', 'PollWatchedSourceAsync(',
      'ListSignedUrlsAsync(', 'CreateSignedUrlAsync(', 'DeleteSignedUrlAsync(',
      'ListSandboxHashesAsync(', 'RegisterSandboxHashAsync(', 'DeleteSandboxHashAsync(',
      'ListOcrLanguagesAsync(', 'ListFormatsAsync(', 'GetUsageAsync(',
      'ListDlqEntriesAsync(', 'GetDlqEntryAsync(', 'ReplayDlqEntryAsync(', 'DeleteDlqEntryAsync(', 'ClearDlqAsync(',
      'SignUrl(', 'VerifyWebhookSignature(',
      'CryptographicOperations.FixedTimeEquals', 'MaxMultipartParts',
    ]) {
      expect(csCode, `.NET SDK missing ${sym}`).toContain(sym);
    }

    for (const lang of ['go', 'php', 'java', 'ruby', 'dotnet']) {
      const readme = fs.readFileSync(path.join(SDK_ROOT, lang, 'README.md'), 'utf8');
      expect(readme.length).toBeGreaterThan(200);
    }
  });

  it('fails closed on CI when any SDK runtime is missing and allows local skips when CI is unset', () => {
    const allPresent = { 'javac and java': true, ruby: true, go: true, php: true, dotnet: true };
    const missingTwo = { 'javac and java': true, ruby: true, go: false, php: false, dotnet: true };
    expect(() => assertRequiredSdkRuntimesOnCi(allPresent, { CI: 'true' })).not.toThrow();
    expect(() => assertRequiredSdkRuntimesOnCi(missingTwo, {})).not.toThrow();
    expect(() => assertRequiredSdkRuntimesOnCi(missingTwo, { CI: 'false' })).not.toThrow();
    expect(() => assertRequiredSdkRuntimesOnCi(missingTwo, { CI: 'true' })).toThrow(/missing: go, php/);
    expect(() => assertRequiredSdkRuntimesOnCi(missingTwo, { CI: '1' })).toThrow(/missing: go, php/);
  });

  describe.skipIf(skipUnless('javac and java', HAS_JAVA))('Java SDK live round-trip against stub HTTP servers', () => {
    it('compiles with --release 11 -Xlint:all -Werror and executes full client, upload bounds, origin isolation, and crypto checks', async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-java-sdk-'));
      rec = createRecorder();
      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const webhookNow = Math.floor(Date.now() / 1000);
      const webhookPayload = '{"event":"job.completed","jobId":"job_java_1"}';
      const webhookSecret = 'whsec_java_test_123';
      const stdSig = `v1,${crypto.createHmac('sha256', webhookSecret).update(`msg_j1.${webhookNow}.${webhookPayload}`).digest('base64')}`;
      const legacySig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(`${webhookNow}.${webhookPayload}`).digest('hex')}`;

      const driverCode = `
import io.filefairy.sdk.*;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;

public final class JavaSdkDriver {
    public static void main(String[] args) throws Exception {
        String apiUrl = args[0];
        String foreignUrl = args[1];
        String apiKey = args[2];
        long futureExp = Long.parseLong(args[3]);
        long whNow = Long.parseLong(args[4]);
        String whPayload = args[5];
        String whSecret = args[6];
        String stdSig = args[7];
        String legacySig = args[8];

        boolean blankRejected = false;
        try { FileFairyClient.builder("   ").build(); } catch (IllegalArgumentException e) { blankRejected = true; }
        boolean badBaseRejected = false;
        try { FileFairyClient.builder(apiKey).baseUrl("not-a-url").build(); } catch (IllegalArgumentException e) { badBaseRejected = true; }

        boolean deepJsonRejected = false;
        StringBuilder deep = new StringBuilder();
        for (int i = 0; i < 66; i++) deep.append('[');
        for (int i = 0; i < 66; i++) deep.append(']');
        try { JsonCodec.parse(deep.toString()); } catch (IllegalArgumentException e) { deepJsonRejected = true; }
        StringBuilder okDepth = new StringBuilder();
        for (int i = 0; i < 64; i++) okDepth.append('[');
        for (int i = 0; i < 64; i++) okDepth.append(']');
        boolean depth64Accepted = JsonCodec.parse(okDepth.toString()) instanceof List<?>;
        boolean badUnicodeEscapeRejected = false;
        try { JsonCodec.parse("{\\"a\\":\\"\\\\" + "u+001\\"}"); } catch (IllegalArgumentException e) { badUnicodeEscapeRejected = true; }
        Map<String, Object> edgeJson = JsonCodec.parseObject("{\\"exp\\":1.5e-3,\\"emoji\\":\\"\\\\uD83D\\\\uDE00\\"}");
        boolean jsonEdgeOk = Double.valueOf(0.0015d).equals(edgeJson.get("exp")) && "😀".equals(edgeJson.get("emoji"));

        FileFairyClient client = FileFairyClient.builder(apiKey).baseUrl(apiUrl).timeout(Duration.ofSeconds(10)).build();

        Map<String, Object> syncConv = client.convert(FileFairyClient.UploadParams
            .of("a,b\\n1,2\\n".getBytes(StandardCharsets.UTF_8), "한글.csv", "json")
            .options(Map.of("quality", 80))
            .idempotencyKey("idem-java-1"));
        Map<String, Object> asyncConv = client.convert(FileFairyClient.UploadParams
            .of("a".getBytes(StandardCharsets.UTF_8), "a.csv", "json")
            .respondAsync(true));
        FileFairyClient.ConvertRawResult rawConv = client.convertRaw(FileFairyClient.UploadParams
            .of("a".getBytes(StandardCharsets.UTF_8), "a.csv", "json"));
        FileFairyClient.ConvertRawResult rawAsync = client.convertRaw(FileFairyClient.UploadParams
            .of("a".getBytes(StandardCharsets.UTF_8), "a.csv", "json").respondAsync(true));

        Map<String, Object> job = client.createJob(FileFairyClient.UploadParams
            .of("x".getBytes(StandardCharsets.UTF_8), "x.csv", "json"));
        Map<String, Object> urlJob = client.createJob(FileFairyClient.UploadParams
            .fromUrl("https://example.org/a.png", "webp"));
        Map<String, Object> graphJob = client.createGraphJob(Map.of("nodes", Map.of()), null, "g-tag", null, null, null);
        Map<String, Object> tasksJob = client.createNamedTasksJob(Map.of("src", Map.of("operation", "import/url")), "t-tag", null, null, null);

        Map<String, Object> listed = client.listJobs(new FileFairyClient.ListJobsParams().status("completed").limit(10).tag("batch").cursor("cur1"));
        Map<String, Object> done = client.waitForJob("job_poll_1", Duration.ofMillis(5), Duration.ofSeconds(2));
        Map<String, Object> waitSrv1 = client.waitForJobServer("job_poll_1", 10);
        Map<String, Object> waitSrv2 = client.waitForJobServer("job_poll_1", 10);
        Map<String, Object> cancelled = client.cancelJob("job_poll_1");

        boolean waitTimedOut = false;
        try { client.waitForJob("job_slow", Duration.ofMillis(20), Duration.ofMillis(10)); } catch (IllegalStateException e) { waitTimedOut = true; }

        byte[] sameBytes = client.download("/api/storage/file/same-origin.bin");
        byte[] foreignBytes = client.download(foreignUrl + "/file.bin");
        byte[] upperForeignBytes = client.download("HTTP" + foreignUrl.substring(4) + "/upper.bin");
        String streamed;
        try (InputStream is = client.downloadStream(foreignUrl + "/stream.bin")) {
            streamed = new String(is.readAllBytes(), StandardCharsets.UTF_8);
        }

        Map<String, Object> rotated = client.rotateWebhookSecret(Map.of("apiKeyId", "k1", "graceSeconds", 3600));
        Map<String, Object> tus = client.uploadTus("123456789".getBytes(StandardCharsets.UTF_8), "한글.pdf", "application/pdf", 4);
        boolean tusStuckRejected = false;
        try { client.uploadTus("1234".getBytes(StandardCharsets.UTF_8), "stuck.bin", null, 2); } catch (IllegalStateException e) { tusStuckRejected = true; }
        boolean tusBadOffsetRejected = false;
        try { client.uploadTus("1234".getBytes(StandardCharsets.UTF_8), "bad-offset.bin", null, 2); } catch (IllegalStateException e) { tusBadOffsetRejected = true; }

        Map<String, Object> mp = client.uploadMultipart("AAAABBBBCC".getBytes(StandardCharsets.UTF_8), "large.bin", null, 4);
        Map<String, Object> mpLargePs = client.uploadMultipart("ABCD".getBytes(StandardCharsets.UTF_8), "large-partsize.bin", null, 4);
        boolean mpHugeRejected = false;
        try { client.uploadMultipart("ABCD".getBytes(StandardCharsets.UTF_8), "too-many.bin", null, 4); } catch (IllegalStateException e) { mpHugeRejected = true; }
        boolean mpDupRejected = false;
        try { client.uploadMultipart("ABCD".getBytes(StandardCharsets.UTF_8), "dup-part.bin", null, 2); } catch (IllegalStateException e) { mpDupRejected = true; }
        boolean mpGapRejected = false;
        try { client.uploadMultipart("ABCD".getBytes(StandardCharsets.UTF_8), "gap-part.bin", null, 2); } catch (IllegalStateException e) { mpGapRejected = true; }

        Map<String, Object> archFile = client.inspectArchive("PK".getBytes(StandardCharsets.UTF_8), null, "a.zip", "pw");
        Map<String, Object> archKey = client.inspectArchive(null, "uploads/k/a.zip", "a.zip", null);

        Map<String, Object> cred = client.createCredential("s3", Map.of("bucket", "b"), "n", 3600);
        client.listCredentials();
        client.deleteCredential("cred_1");

        client.createPreset(Map.of("name", "p"));
        client.listPresets();
        client.getPreset("pre_1");
        client.updatePreset("pre_1", Map.of("name", "p2"));
        client.deletePreset("pre_1");

        client.createWatchedSource(Map.of("name", "w"));
        client.listWatchedSources();
        client.getWatchedSource("ws_1");
        client.updateWatchedSource("ws_1", Map.of("name", "w2"));
        Map<String, Object> polled = client.pollWatchedSource("ws_1");
        client.deleteWatchedSource("ws_1");

        client.listSignedUrls();
        client.createSignedUrl(Map.of("name", "su"));
        client.deleteSignedUrl("su_1");

        client.listSandboxHashes();
        client.registerSandboxHash("d41d8cd98f00b204e9800998ecf8427e", "empty");
        client.deleteSandboxHash("d41d8cd98f00b204e9800998ecf8427e");

        Map<String, Object> ocr = client.listOcrLanguages();
        Map<String, Object> formats = client.listFormats("png", "webp");

        Map<String, Object> usage = client.getUsage();
        Map<String, Object> dlqList = client.listDlqEntries(10, 5);
        boolean dlqBadLimitRejected = false;
        try { client.listDlqEntries(0, null); } catch (IllegalArgumentException e) { dlqBadLimitRejected = true; }
        boolean dlqBadOffsetRejected = false;
        try { client.listDlqEntries(null, -1); } catch (IllegalArgumentException e) { dlqBadOffsetRejected = true; }
        Map<String, Object> dlqEntry = client.getDlqEntry("dlq_1");
        Map<String, Object> dlqReplay = client.replayDlqEntry("dlq_1");
        client.deleteDlqEntry("dlq_1");
        boolean dlqBlankIdRejected = false;
        try { client.deleteDlqEntry("  "); } catch (IllegalArgumentException e) { dlqBlankIdRejected = true; }
        Map<String, Object> dlqClear = client.clearDlq();

        int err429Status = 0;
        String err429Detail = "";
        try { client.getJob("rate_limited"); } catch (FileFairyApiException e) {
            err429Status = e.getStatus();
            err429Detail = String.valueOf(e.getProblem().get("detail"));
        }

        FileFairyCrypto.SignUrlResult signedWithExp = FileFairyClient.signUrl(
            new FileFairyCrypto.SignUrlParams("su_java_1", "java-secret-xyz", Map.of("tasks", Map.of("src", Map.of("operation", "import/url", "url", "https://example.org/a.png"))))
                .baseUrl("https://convert.aquilaxk.site")
                .cacheKey("j:v1")
                .exp(futureExp)
                .inline(true));
        FileFairyCrypto.SignUrlResult signedNoExp = FileFairyClient.signUrl(
            new FileFairyCrypto.SignUrlParams("su_java_1", "java-secret-xyz", Map.of("tasks", Map.of("src", Map.of("operation", "import/url", "url", "https://example.org/a.png"))))
                .baseUrl("https://convert.aquilaxk.site"));
        boolean badExpRejected = false;
        try {
            FileFairyClient.signUrl(new FileFairyCrypto.SignUrlParams("su_1", "s", "{}").exp("-5"));
        } catch (IllegalArgumentException e) { badExpRejected = true; }

        boolean whStdOk = FileFairyClient.verifyWebhookSignature(whPayload, "v1,bad " + stdSig, whNow, whSecret, 300, "msg_j1");
        boolean whStdExpired = FileFairyClient.verifyWebhookSignature(whPayload, stdSig, whNow - 600, whSecret, 300, "msg_j1");
        boolean whStdMissingId = FileFairyClient.verifyWebhookSignature(whPayload, stdSig, whNow, whSecret, 300, null);
        boolean whLegacyOk = FileFairyClient.verifyWebhookSignature(whPayload, legacySig, whNow, whSecret, 300, null);
        boolean whTampered = FileFairyClient.verifyWebhookSignature(whPayload + "!", legacySig, whNow, whSecret, 300, null);
        boolean whEmptySecret = FileFairyClient.verifyWebhookSignature(whPayload, stdSig, whNow, "", 300, "msg_j1");
        boolean whNegTol = FileFairyClient.verifyWebhookSignature(whPayload, stdSig, whNow, whSecret, -1, "msg_j1");

        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("blankRejected", blankRejected);
        summary.put("badBaseRejected", badBaseRejected);
        summary.put("deepJsonRejected", deepJsonRejected);
        summary.put("depth64Accepted", depth64Accepted);
        summary.put("badUnicodeEscapeRejected", badUnicodeEscapeRejected);
        summary.put("jsonEdgeOk", jsonEdgeOk);
        summary.put("syncIdem", syncConv.get("idem"));
        summary.put("asyncStatus", asyncConv.get("status"));
        summary.put("rawBytes", new String(rawConv.getBytes(), StandardCharsets.UTF_8));
        summary.put("rawAsyncAccepted", rawAsync.isAccepted());
        summary.put("jobId", job.get("jobId"));
        summary.put("urlJobId", urlJob.get("jobId"));
        summary.put("graphJobId", graphJob.get("jobId"));
        summary.put("tasksJobId", tasksJob.get("jobId"));
        summary.put("listedTag", listed.get("tag"));
        summary.put("doneStatus", done.get("status"));
        summary.put("waitSrv1TimedOut", waitSrv1.get("timedOut"));
        summary.put("waitSrv2Status", waitSrv2.get("status"));
        summary.put("cancelledStatus", cancelled.get("status"));
        summary.put("waitTimedOut", waitTimedOut);
        summary.put("sameBytes", new String(sameBytes, StandardCharsets.UTF_8));
        summary.put("foreignBytes", new String(foreignBytes, StandardCharsets.UTF_8));
        summary.put("upperForeignBytes", new String(upperForeignBytes, StandardCharsets.UTF_8));
        summary.put("streamed", streamed);
        summary.put("rotatedSecret", rotated.get("secret"));
        summary.put("tusKey", tus.get("storageKey"));
        summary.put("tusStuckRejected", tusStuckRejected);
        summary.put("tusBadOffsetRejected", tusBadOffsetRejected);
        summary.put("mpKey", mp.get("storageKey"));
        summary.put("mpLargePsKey", mpLargePs.get("storageKey"));
        summary.put("mpHugeRejected", mpHugeRejected);
        summary.put("mpDupRejected", mpDupRejected);
        summary.put("mpGapRejected", mpGapRejected);
        summary.put("archFileFmt", archFile.get("format"));
        summary.put("archKeyFmt", archKey.get("format"));
        summary.put("credRef", cred.get("credentialRef"));
        summary.put("polled", polled.get("polled"));
        summary.put("ocrCount", ((List<?>) ocr.get("languages")).size());
        summary.put("formatsCount", ((List<?>) formats.get("pairs")).size());
        summary.put("usagePlan", usage.get("plan"));
        summary.put("dlqListLimit", dlqList.get("limit"));
        summary.put("dlqListOffset", dlqList.get("offset"));
        summary.put("dlqBadLimitRejected", dlqBadLimitRejected);
        summary.put("dlqBadOffsetRejected", dlqBadOffsetRejected);
        summary.put("dlqEntryPresent", dlqEntry.get("entry") != null);
        summary.put("dlqReplayed", dlqReplay.get("replayed"));
        summary.put("dlqBlankIdRejected", dlqBlankIdRejected);
        summary.put("dlqCleared", dlqClear.get("deleted"));
        summary.put("err429Status", err429Status);
        summary.put("err429Detail", err429Detail);
        summary.put("signedWithExp", signedWithExp.getUrl());
        summary.put("signedNoExp", signedNoExp.getUrl());
        summary.put("badExpRejected", badExpRejected);
        summary.put("whStdOk", whStdOk);
        summary.put("whStdExpired", whStdExpired);
        summary.put("whStdMissingId", whStdMissingId);
        summary.put("whLegacyOk", whLegacyOk);
        summary.put("whTampered", whTampered);
        summary.put("whEmptySecret", whEmptySecret);
        summary.put("whNegTol", whNegTol);
        System.out.println(JsonCodec.stringify(summary));
    }
}
`;
      try {
        const sdkJavaDir = path.join(SDK_ROOT, 'java', 'src', 'main', 'java', 'io', 'filefairy', 'sdk');
        const sdkFiles = fs.readdirSync(sdkJavaDir).filter((f) => f.endsWith('.java')).map((f) => path.join(sdkJavaDir, f));
        const driverPath = path.join(scratch, 'JavaSdkDriver.java');
        fs.writeFileSync(driverPath, driverCode, 'utf8');

        await execFileAsync('javac', ['--release', '11', '-Xlint:all', '-Werror', '-d', scratch, ...sdkFiles]);
        await execFileAsync('javac', ['-cp', scratch, '-d', scratch, driverPath]);
        const { stdout } = await execFileAsync('java', [
          '-cp',
          scratch,
          'JavaSdkDriver',
          apiBaseUrl,
          foreignBaseUrl,
          API_KEY,
          String(futureExp),
          String(webhookNow),
          webhookPayload,
          webhookSecret,
          stdSig,
          legacySig,
        ]);
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        expect(parsed).toMatchObject({
          blankRejected: true,
          badBaseRejected: true,
          deepJsonRejected: true,
          depth64Accepted: true,
          badUnicodeEscapeRejected: true,
          jsonEdgeOk: true,
          syncIdem: 'idem-java-1',
          asyncStatus: 'accepted',
          rawBytes: 'RAW-RESULT-BYTES',
          rawAsyncAccepted: true,
          jobId: 'job_poll_1',
          urlJobId: 'job_url_1',
          graphJobId: 'job_graph_1',
          tasksJobId: 'job_tasks_1',
          listedTag: 'batch',
          doneStatus: 'completed',
          waitSrv1TimedOut: true,
          waitSrv2Status: 'completed',
          cancelledStatus: 'cancelled',
          waitTimedOut: true,
          sameBytes: 'SAME-ORIGIN-DATA',
          foreignBytes: 'FOREIGN-ORIGIN-DATA',
          upperForeignBytes: 'FOREIGN-ORIGIN-DATA',
          streamed: 'FOREIGN-ORIGIN-DATA',
          rotatedSecret: 'whsec_rotated_1',
          tusKey: 'uploads/tus_ok/doc.pdf',
          tusStuckRejected: true,
          tusBadOffsetRejected: true,
          mpKey: 'uploads/mp_ok_1/final.bin',
          mpLargePsKey: 'uploads/mp_ok_1/final.bin',
          mpHugeRejected: true,
          mpDupRejected: true,
          mpGapRejected: true,
          archFileFmt: 'zip',
          archKeyFmt: 'zip',
          credRef: 'cred_1',
          polled: true,
          ocrCount: 2,
          formatsCount: 1,
          usagePlan: 'pro',
          dlqListLimit: '10',
          dlqListOffset: '5',
          dlqBadLimitRejected: true,
          dlqBadOffsetRejected: true,
          dlqEntryPresent: true,
          dlqReplayed: true,
          dlqBlankIdRejected: true,
          dlqCleared: 2,
          err429Status: 429,
          err429Detail: 'Rate limit exceeded',
          badExpRejected: true,
          whStdOk: true,
          whStdExpired: false,
          whStdMissingId: false,
          whLegacyOk: true,
          whTampered: false,
          whEmptySecret: false,
          whNegTol: false,
        });

        expect(rec.uploadedConvertBodies[0]).toContain('filename="한글.csv"');
        expect(rec.sameOriginDownloadAuths).toEqual([`Bearer ${API_KEY}`]);
        expect(rec.foreignDownloadAuths).toEqual([undefined, undefined, undefined]);
        expect(rec.presignedPutAuths).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
        expect(rec.presignedParts).toEqual([2, 3]);
        expect(rec.multipartChunks).toEqual(['AAAA', 'BBBB', 'CC']);
        expect(rec.tusOffsets).toEqual([0, 4, 8]);

        const urlWithExp = new URL(String(parsed.signedWithExp));
        expect(
          verifySignedUrlSignature({
            baseId: 'su_java_1',
            signingSecret: 'java-secret-xyz',
            rawJobParam: urlWithExp.searchParams.get('job'),
            signature: urlWithExp.searchParams.get('s'),
            cacheKey: urlWithExp.searchParams.get('cache_key'),
            exp: urlWithExp.searchParams.get('exp'),
          }).ok
        ).toBe(true);
        const urlNoExp = new URL(String(parsed.signedNoExp));
        expect(urlNoExp.searchParams.has('exp')).toBe(false);
        expect(
          verifySignedUrlSignature({
            baseId: 'su_java_1',
            signingSecret: 'java-secret-xyz',
            rawJobParam: urlNoExp.searchParams.get('job'),
            signature: urlNoExp.searchParams.get('s'),
          }).ok
        ).toBe(true);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe.skipIf(skipUnless('ruby', HAS_RUBY))('Ruby SDK live round-trip against stub HTTP servers', () => {
    it('passes ruby -wc on every file and executes full client, upload bounds, origin isolation, and crypto checks', async () => {
      const rubyDir = path.join(SDK_ROOT, 'ruby');
      const rubyFiles = [
        path.join(rubyDir, 'filefairy-sdk.gemspec'),
        path.join(rubyDir, 'lib', 'filefairy.rb'),
        ...fs.readdirSync(path.join(rubyDir, 'lib', 'filefairy')).map((f) => path.join(rubyDir, 'lib', 'filefairy', f)),
      ];
      for (const file of rubyFiles) {
        const { stdout } = await execFileAsync('ruby', ['-wc', file]);
        expect(stdout).toContain('Syntax OK');
      }

      rec = createRecorder();
      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const webhookNow = Math.floor(Date.now() / 1000);
      const webhookPayload = '{"event":"job.completed","jobId":"job_rb_1"}';
      const webhookSecret = 'whsec_ruby_test_123';
      const stdSig = `v1,${crypto.createHmac('sha256', webhookSecret).update(`msg_r1.${webhookNow}.${webhookPayload}`).digest('base64')}`;
      const legacySig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(`${webhookNow}.${webhookPayload}`).digest('hex')}`;

      const rubyDriver = `
require "json"
require "filefairy"

api_url, foreign_url, api_key, future_exp, wh_now, wh_payload, wh_secret, std_sig, legacy_sig = ARGV
future_exp = future_exp.to_i
wh_now = wh_now.to_i

blank_rejected = begin
  FileFairy::Client.new(api_key: "   ")
  false
rescue ArgumentError
  true
end
bad_base_rejected = begin
  FileFairy::Client.new(api_key: api_key, base_url: "not-a-url")
  false
rescue ArgumentError
  true
end

client = FileFairy::Client.new(api_key: api_key, base_url: api_url, timeout: 10.0)
sync_conv = client.convert(file: "a,b\\n1,2\\n", filename: "한글.csv", target_format: "json", options: { "quality" => 80 }, idempotency_key: "idem-rb-1")
async_conv = client.convert(file: "a", filename: "a.csv", target_format: "json", respond_async: true)
raw_conv = client.convert(file: "a", filename: "a.csv", target_format: "json", raw: true)
raw_async = client.convert(file: "a", filename: "a.csv", target_format: "json", raw: true, respond_async: true)

job = client.create_job(file: "x", filename: "x.csv", target_format: "json")
url_job = client.create_job(source_url: "https://example.org/a.png", target_format: "webp")
graph_job = client.create_graph_job(graph: { "nodes" => {} }, tag: "g-tag")
tasks_job = client.create_named_tasks_job(tasks: { "src" => { "operation" => "import/url" } }, tag: "t-tag")

listed = client.list_jobs(status: "completed", limit: 10, tag: "batch", cursor: "cur1")
done = client.wait_for_job("job_poll_1", interval: 0.005, timeout: 2.0)
wait_srv_1 = client.wait_for_job_server("job_poll_1", timeout_seconds: 10)
wait_srv_2 = client.wait_for_job_server("job_poll_1", timeout_seconds: 10)
cancelled = client.cancel_job("job_poll_1")

wait_timed_out = begin
  client.wait_for_job("job_slow", interval: 0.02, timeout: 0.01)
  false
rescue RuntimeError
  true
end

same_bytes = client.download("/api/storage/file/same-origin.bin")
foreign_bytes = client.download("#{foreign_url}/file.bin")
upper_foreign_bytes = client.download("HTTP#{foreign_url[4..]}#{''}/upper.bin")
stream_buf = +""
client.download_stream("#{foreign_url}/stream.bin") { |chunk| stream_buf << chunk }

rotated = client.rotate_webhook_secret(api_key_id: "k1", grace_seconds: 3600)
tus = client.upload_tus("123456789", filename: "한글.pdf", mime_type: "application/pdf", chunk_size: 4)
tus_stuck_rejected = begin
  client.upload_tus("1234", filename: "stuck.bin", chunk_size: 2)
  false
rescue RuntimeError
  true
end
tus_bad_offset_rejected = begin
  client.upload_tus("1234", filename: "bad-offset.bin", chunk_size: 2)
  false
rescue RuntimeError
  true
end

mp = client.upload_multipart("AAAABBBBCC", filename: "large.bin", part_size: 4)
mp_huge_rejected = begin
  client.upload_multipart("ABCD", filename: "too-many.bin", part_size: 4)
  false
rescue RuntimeError
  true
end
mp_dup_rejected = begin
  client.upload_multipart("ABCD", filename: "dup-part.bin", part_size: 2)
  false
rescue RuntimeError
  true
end
mp_gap_rejected = begin
  client.upload_multipart("ABCD", filename: "gap-part.bin", part_size: 2)
  false
rescue RuntimeError
  true
end

arch_file = client.inspect_archive(file: "PK", filename: "a.zip", password: "pw")
arch_key = client.inspect_archive(storage_key: "uploads/k/a.zip", filename: "a.zip")

cred = client.create_credential(provider_type: "s3", credentials: { "bucket" => "b" }, name: "n", ttl_seconds: 3600)
client.list_credentials
client.delete_credential("cred_1")

client.create_preset({ "name" => "p" })
client.list_presets
client.get_preset("pre_1")
client.update_preset("pre_1", { "name" => "p2" })
client.delete_preset("pre_1")

client.create_watched_source({ "name" => "w" })
client.list_watched_sources
client.get_watched_source("ws_1")
client.update_watched_source("ws_1", { "name" => "w2" })
polled = client.poll_watched_source("ws_1")
client.delete_watched_source("ws_1")

client.list_signed_urls
client.create_signed_url({ "name" => "su" })
client.delete_signed_url("su_1")

client.list_sandbox_hashes
client.register_sandbox_hash("d41d8cd98f00b204e9800998ecf8427e", label: "empty")
client.delete_sandbox_hash("d41d8cd98f00b204e9800998ecf8427e")

ocr = client.list_ocr_languages
formats = client.list_formats(source: "png", target: "webp")

usage = client.get_usage
dlq_list = client.list_dlq_entries(limit: 10, offset: 5)
dlq_bad_limit_rejected = begin
  client.list_dlq_entries(limit: 0)
  false
rescue ArgumentError
  true
end
dlq_bad_offset_rejected = begin
  client.list_dlq_entries(offset: -1)
  false
rescue ArgumentError
  true
end
dlq_entry = client.get_dlq_entry("dlq_1")
dlq_replay = client.replay_dlq_entry("dlq_1")
client.delete_dlq_entry("dlq_1")
dlq_blank_id_rejected = begin
  client.delete_dlq_entry("  ")
  false
rescue ArgumentError
  true
end
dlq_clear = client.clear_dlq

err_429 = nil
begin
  client.get_job("rate_limited")
rescue FileFairy::ApiError => e
  err_429 = [e.status, e.problem["detail"]]
end

signed_with_exp = FileFairy::Client.sign_url(
  base_id: "su_rb_1",
  secret: "ruby-secret-xyz",
  job: { "tasks" => { "src" => { "operation" => "import/url", "url" => "https://example.org/a.png" } } },
  cache_key: "rb:v1",
  exp: future_exp,
  inline: true
)
signed_no_exp = FileFairy::Client.sign_url(
  base_id: "su_rb_1",
  secret: "ruby-secret-xyz",
  job: { "tasks" => { "src" => { "operation" => "import/url", "url" => "https://example.org/a.png" } } }
)
bad_exp_rejected = begin
  FileFairy::Client.sign_url(base_id: "su_1", secret: "s", job: "{}", exp: "-5")
  false
rescue ArgumentError
  true
end

puts JSON.generate({
  blankRejected: blank_rejected,
  badBaseRejected: bad_base_rejected,
  syncIdem: sync_conv["idem"],
  asyncStatus: async_conv["status"],
  rawBytes: raw_conv,
  rawAsyncStatus: raw_async["status"],
  jobId: job["jobId"],
  urlJobId: url_job["jobId"],
  graphJobId: graph_job["jobId"],
  tasksJobId: tasks_job["jobId"],
  listedTag: listed["tag"],
  doneStatus: done["status"],
  waitSrv1TimedOut: wait_srv_1["timedOut"],
  waitSrv2Status: wait_srv_2["status"],
  cancelledStatus: cancelled["status"],
  waitTimedOut: wait_timed_out,
  sameBytes: same_bytes,
  foreignBytes: foreign_bytes,
  upperForeignBytes: upper_foreign_bytes,
  streamed: stream_buf,
  rotatedSecret: rotated["secret"],
  tusKey: tus["storageKey"],
  tusStuckRejected: tus_stuck_rejected,
  tusBadOffsetRejected: tus_bad_offset_rejected,
  mpKey: mp["storageKey"],
  mpHugeRejected: mp_huge_rejected,
  mpDupRejected: mp_dup_rejected,
  mpGapRejected: mp_gap_rejected,
  archFileFmt: arch_file["format"],
  archKeyFmt: arch_key["format"],
  credRef: cred["credentialRef"],
  polled: polled["polled"],
  ocrCount: ocr["languages"].length,
  formatsCount: formats["pairs"].length,
  usagePlan: usage["plan"],
  dlqListLimit: dlq_list["limit"],
  dlqListOffset: dlq_list["offset"],
  dlqBadLimitRejected: dlq_bad_limit_rejected,
  dlqBadOffsetRejected: dlq_bad_offset_rejected,
  dlqEntryPresent: !dlq_entry["entry"].nil?,
  dlqReplayed: dlq_replay["replayed"],
  dlqBlankIdRejected: dlq_blank_id_rejected,
  dlqCleared: dlq_clear["deleted"],
  err429: err_429,
  signedWithExp: signed_with_exp["url"],
  signedNoExp: signed_no_exp["url"],
  badExpRejected: bad_exp_rejected,
  whStdOk: FileFairy::Client.verify_webhook_signature(wh_payload, "v1,bad #{std_sig}", wh_now, wh_secret, delivery_id: "msg_r1"),
  whStdExpired: FileFairy::Client.verify_webhook_signature(wh_payload, std_sig, wh_now - 600, wh_secret, tolerance_seconds: 300, delivery_id: "msg_r1"),
  whStdMissingId: FileFairy::Client.verify_webhook_signature(wh_payload, std_sig, wh_now, wh_secret),
  whLegacyOk: FileFairy::Client.verify_webhook_signature(wh_payload, legacy_sig, wh_now, wh_secret),
  whTampered: FileFairy::Client.verify_webhook_signature("#{wh_payload}!", legacy_sig, wh_now, wh_secret),
  whEmptySecret: FileFairy::Client.verify_webhook_signature(wh_payload, std_sig, wh_now, "", delivery_id: "msg_r1"),
  whNegTol: FileFairy::Client.verify_webhook_signature(wh_payload, std_sig, wh_now, wh_secret, tolerance_seconds: -1, delivery_id: "msg_r1"),
})
`;
      const { stdout } = await execFileAsync('ruby', [
        '-I',
        path.join(rubyDir, 'lib'),
        '-e',
        rubyDriver,
        apiBaseUrl,
        foreignBaseUrl,
        API_KEY,
        String(futureExp),
        String(webhookNow),
        webhookPayload,
        webhookSecret,
        stdSig,
        legacySig,
      ]);

      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        blankRejected: true,
        badBaseRejected: true,
        syncIdem: 'idem-rb-1',
        asyncStatus: 'accepted',
        rawBytes: 'RAW-RESULT-BYTES',
        rawAsyncStatus: 'accepted',
        jobId: 'job_poll_1',
        urlJobId: 'job_url_1',
        graphJobId: 'job_graph_1',
        tasksJobId: 'job_tasks_1',
        listedTag: 'batch',
        doneStatus: 'completed',
        waitSrv1TimedOut: true,
        waitSrv2Status: 'completed',
        cancelledStatus: 'cancelled',
        waitTimedOut: true,
        sameBytes: 'SAME-ORIGIN-DATA',
        foreignBytes: 'FOREIGN-ORIGIN-DATA',
        upperForeignBytes: 'FOREIGN-ORIGIN-DATA',
        streamed: 'FOREIGN-ORIGIN-DATA',
        rotatedSecret: 'whsec_rotated_1',
        tusKey: 'uploads/tus_ok/doc.pdf',
        tusStuckRejected: true,
        tusBadOffsetRejected: true,
        mpKey: 'uploads/mp_ok_1/final.bin',
        mpHugeRejected: true,
        mpDupRejected: true,
        mpGapRejected: true,
        archFileFmt: 'zip',
        archKeyFmt: 'zip',
        credRef: 'cred_1',
        polled: true,
        ocrCount: 2,
        formatsCount: 1,
        usagePlan: 'pro',
        dlqListLimit: '10',
        dlqListOffset: '5',
        dlqBadLimitRejected: true,
        dlqBadOffsetRejected: true,
        dlqEntryPresent: true,
        dlqReplayed: true,
        dlqBlankIdRejected: true,
        dlqCleared: 2,
        err429: [429, 'Rate limit exceeded'],
        badExpRejected: true,
        whStdOk: true,
        whStdExpired: false,
        whStdMissingId: false,
        whLegacyOk: true,
        whTampered: false,
        whEmptySecret: false,
        whNegTol: false,
      });

      expect(rec.uploadedConvertBodies[0]).toContain('filename="한글.csv"');
      expect(rec.sameOriginDownloadAuths).toEqual([`Bearer ${API_KEY}`]);
      expect(rec.foreignDownloadAuths).toEqual([undefined, undefined, undefined]);
      expect(rec.presignedPutAuths).toEqual([undefined, undefined, undefined]);
      expect(rec.presignedParts).toEqual([2, 3]);
      expect(rec.multipartChunks).toEqual(['AAAA', 'BBBB', 'CC']);
      expect(rec.tusOffsets).toEqual([0, 4, 8]);

      const urlWithExp = new URL(String(parsed.signedWithExp));
      expect(
        verifySignedUrlSignature({
          baseId: 'su_rb_1',
          signingSecret: 'ruby-secret-xyz',
          rawJobParam: urlWithExp.searchParams.get('job'),
          signature: urlWithExp.searchParams.get('s'),
          cacheKey: urlWithExp.searchParams.get('cache_key'),
          exp: urlWithExp.searchParams.get('exp'),
        }).ok
      ).toBe(true);
      const urlNoExp = new URL(String(parsed.signedNoExp));
      expect(urlNoExp.searchParams.has('exp')).toBe(false);
      expect(
        verifySignedUrlSignature({
          baseId: 'su_rb_1',
          signingSecret: 'ruby-secret-xyz',
          rawJobParam: urlNoExp.searchParams.get('job'),
          signature: urlNoExp.searchParams.get('s'),
        }).ok
      ).toBe(true);
    }, 60_000);
  });

  describe.skipIf(skipUnless('go', HAS_GO))('Go SDK live go test suite', () => {
    it('passes go vet and go test ./... cleanly', async () => {
      const goDir = path.join(SDK_ROOT, 'go');
      await execFileAsync('go', ['vet', './...'], { cwd: goDir });
      const { stdout } = await execFileAsync('go', ['test', '-v', './...'], { cwd: goDir });
      expect(stdout).toMatch(/--- PASS: TestClientLifecycleAndDownloadOriginIsolation/);
      expect(stdout).toMatch(/--- PASS: TestSignURLAndVerifyWebhookSignature/);
      expect(stdout).toMatch(/--- PASS: TestUploadsAndBounds/);
      expect(stdout).toMatch(/--- PASS: TestSecurityAndEdgeCaseRegressions/);
      expect(stdout).toMatch(/--- PASS: TestUsageAndWebhookDLQ/);
      expect(stdout).toMatch(/\bok\s+github\.com\/AquilaXk\/filefairy\/sdk\/go\b/);
    }, 60_000);
  });

  describe.skipIf(skipUnless('php', HAS_PHP))('PHP SDK live test suite', () => {
    it('passes php -l, FileFairyClientTest.php, and a live CurlTransport round-trip against stub HTTP servers', async () => {
      const phpSrc = path.join(SDK_ROOT, 'php', 'src');
      const phpFiles = fs.readdirSync(phpSrc).filter((f) => f.endsWith('.php')).sort();
      expect(phpFiles).toEqual([
        'ApiException.php',
        'CurlTransport.php',
        'FileFairyClient.php',
        'HttpResponse.php',
        'MultipartForm.php',
        'TransportInterface.php',
      ]);
      for (const file of phpFiles) {
        const { stdout } = await execFileAsync('php', ['-l', path.join(phpSrc, file)]);
        expect(stdout).toMatch(/No syntax errors detected/);
      }
      const { stdout: unitOut } = await execFileAsync('php', ['-d', 'zend.assertions=1', '-d', 'assert.exception=1', path.join(SDK_ROOT, 'php', 'tests', 'FileFairyClientTest.php')]);
      expect(unitOut.trim()).toBe('PHP_SDK_TESTS_OK');

      rec = createRecorder();
      const futureExp = Math.floor(Date.now() / 1000) + 600;
      const phpDriver = `
foreach (['ApiException', 'HttpResponse', 'TransportInterface', 'CurlTransport', 'MultipartForm', 'FileFairyClient'] as $cls) {
  require_once $argv[1] . '/' . $cls . '.php';
}
$client = new FileFairy\\FileFairyClient($argv[4], $argv[2], 10.0);
$conv = $client->convert(['file' => "a,b\\n1,2\\n", 'filename' => '한글.csv', 'targetFormat' => 'json', 'idempotencyKey' => 'idem-php-1']);
$same = $client->download('/api/storage/file/same-origin.bin');
$foreign = $client->download('HTTP' . substr($argv[3], 4) . '/upper.bin');
$streamed = '';
$client->downloadStream($argv[3] . '/stream.bin', static function (string $c) use (&$streamed): void { $streamed .= $c; });
$tus = $client->uploadTus('123456789', '한글.pdf', 'application/pdf', 4);
$mp = $client->uploadMultipart('AAAABBBBCC', 'large.bin', null, 4);
$usage = $client->getUsage();
$dlqList = $client->listDlqEntries(10, 5);
$dlqEntry = $client->getDlqEntry('dlq_1');
$dlqReplay = $client->replayDlqEntry('dlq_1');
$client->deleteDlqEntry('dlq_1');
$dlqClear = $client->clearDlq();
$signed = FileFairy\\FileFairyClient::signUrl(
  baseId: 'su_php_live',
  secret: 'php-secret-xyz',
  job: ['tasks' => ['src' => ['operation' => 'import/url', 'url' => 'https://example.org/a.png']]],
  cacheKey: 'php:v1',
  exp: (int) $argv[5],
  inline: true,
);
echo json_encode([
  'syncIdem' => $conv['idem'],
  'sameBytes' => $same,
  'foreignBytes' => $foreign,
  'streamed' => $streamed,
  'tusKey' => $tus['storageKey'] ?? null,
  'mpKey' => $mp['storageKey'],
  'usagePlan' => $usage['plan'] ?? null,
  'dlqListLimit' => $dlqList['limit'] ?? null,
  'dlqListOffset' => $dlqList['offset'] ?? null,
  'dlqEntryPresent' => isset($dlqEntry['entry']),
  'dlqReplayed' => $dlqReplay['replayed'] ?? null,
  'dlqCleared' => $dlqClear['deleted'] ?? null,
  'signedUrl' => $signed['url'],
], JSON_THROW_ON_ERROR);
`;
      const { stdout: liveOut } = await execFileAsync('php', ['-r', phpDriver, phpSrc, apiBaseUrl, foreignBaseUrl, API_KEY, String(futureExp)]);
      const parsed = JSON.parse(liveOut) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        syncIdem: 'idem-php-1',
        sameBytes: 'SAME-ORIGIN-DATA',
        foreignBytes: 'FOREIGN-ORIGIN-DATA',
        streamed: 'FOREIGN-ORIGIN-DATA',
        tusKey: 'uploads/tus_ok/doc.pdf',
        mpKey: 'uploads/mp_ok_1/final.bin',
        usagePlan: 'pro',
        dlqListLimit: '10',
        dlqListOffset: '5',
        dlqEntryPresent: true,
        dlqReplayed: true,
        dlqCleared: 2,
      });
      expect(rec.uploadedConvertBodies[0]).toContain('filename="한글.csv"');
      expect(rec.sameOriginDownloadAuths).toEqual([`Bearer ${API_KEY}`]);
      expect(rec.foreignDownloadAuths).toEqual([undefined, undefined]);
      expect(rec.presignedPutAuths).toEqual([undefined, undefined, undefined]);
      for (const ct of rec.presignedPutContentTypes) {
        expect(ct ?? '').not.toContain('application/x-www-form-urlencoded');
      }
      const signedUrl = new URL(String(parsed.signedUrl));
      expect(
        verifySignedUrlSignature({
          baseId: 'su_php_live',
          signingSecret: 'php-secret-xyz',
          rawJobParam: signedUrl.searchParams.get('job'),
          signature: signedUrl.searchParams.get('s'),
          cacheKey: signedUrl.searchParams.get('cache_key'),
          exp: signedUrl.searchParams.get('exp'),
        }).ok
      ).toBe(true);
    }, 60_000);
  });

  describe.skipIf(skipUnless('dotnet', HAS_DOTNET))('.NET SDK live build and round-trip suite', () => {
    it('builds FileFairy.Sdk.csproj with /warnaserror in an isolated scratch directory and executes a live round-trip', async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-dotnet-sdk-'));
      try {
        const sdkCopyDir = path.join(scratch, 'sdk');
        const driverDir = path.join(scratch, 'driver');
        fs.cpSync(path.join(SDK_ROOT, 'dotnet'), sdkCopyDir, { recursive: true });
        fs.mkdirSync(driverDir, { recursive: true });

        fs.writeFileSync(
          path.join(driverDir, 'Driver.csproj'),
          `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net8.0</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
    <Nullable>enable</Nullable>
  </PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../sdk/FileFairy.Sdk.csproj" />
  </ItemGroup>
</Project>
`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(driverDir, 'Program.cs'),
          `using System.Text;
using System.Text.Json;
using FileFairy.Sdk;

var apiUrl = args[0];
var foreignUrl = args[1];
var apiKey = args[2];
var futureExp = args[3];
var whNow = long.Parse(args[4]);
var whPayload = args[5];
var whSecret = args[6];
var stdSig = args[7];

using var client = new FileFairyClient(apiKey, apiUrl, TimeSpan.FromSeconds(10));
var conv = await client.ConvertAsync(new UploadParams { File = Encoding.UTF8.GetBytes("a,b\\n1,2\\n"), Filename = "한글.csv", TargetFormat = "json", IdempotencyKey = "idem-cs-1" });
var graphFromJson = await client.CreateGraphJobAsync(graph: "{\\"nodes\\":{}}", tag: "cs-json");
var same = Encoding.UTF8.GetString(await client.DownloadAsync("/api/storage/file/same-origin.bin"));
var upperForeign = Encoding.UTF8.GetString(await client.DownloadAsync("HTTP" + foreignUrl[4..] + "/upper.bin"));
string streamed;
await using (var s = await client.DownloadStreamAsync(foreignUrl + "/stream.bin"))
using (var ms = new MemoryStream())
{
    await s.CopyToAsync(ms);
    streamed = Encoding.UTF8.GetString(ms.ToArray());
}
var tus = await client.UploadTusAsync(Encoding.UTF8.GetBytes("123456789"), "한글.pdf", "application/pdf", 4);
var tusBadRejected = false;
try { await client.UploadTusAsync(Encoding.UTF8.GetBytes("1234"), "bad-offset.bin", null, 2); } catch (InvalidOperationException) { tusBadRejected = true; }
var mp = await client.UploadMultipartAsync(Encoding.UTF8.GetBytes("AAAABBBBCC"), "large.bin", null, 4);
var mpLarge = await client.UploadMultipartAsync(Encoding.UTF8.GetBytes("ABCD"), "large-partsize.bin", null, 4);
var usage = await client.GetUsageAsync();
var dlqList = await client.ListDlqEntriesAsync(limit: 10, offset: 5);
var dlqBadLimit = false;
try { await client.ListDlqEntriesAsync(limit: 0); } catch (ArgumentOutOfRangeException) { dlqBadLimit = true; }
var dlqBadOffset = false;
try { await client.ListDlqEntriesAsync(offset: -1); } catch (ArgumentOutOfRangeException) { dlqBadOffset = true; }
var dlqEntry = await client.GetDlqEntryAsync("dlq_1");
var dlqReplay = await client.ReplayDlqEntryAsync("dlq_1");
await client.DeleteDlqEntryAsync("dlq_1");
var dlqBlankId = false;
try { await client.DeleteDlqEntryAsync("  "); } catch (ArgumentException) { dlqBlankId = true; }
var dlqClear = await client.ClearDlqAsync();
var signed = FileFairyClient.SignUrl(new SignUrlParams
{
    BaseId = "su_cs_live",
    Secret = "cs-secret-xyz",
    Job = new Dictionary<string, object> { ["tasks"] = new Dictionary<string, object> { ["src"] = new Dictionary<string, object> { ["operation"] = "import/url", ["url"] = "https://example.org/a.png" } } },
    CacheKey = "cs:v1",
    Exp = futureExp,
    Inline = true,
});
Console.WriteLine(JsonSerializer.Serialize(new Dictionary<string, object?>
{
    ["syncIdem"] = conv.GetProperty("idem").GetString(),
    ["graphJobId"] = graphFromJson.JobId,
    ["sameBytes"] = same,
    ["foreignBytes"] = upperForeign,
    ["streamed"] = streamed,
    ["tusKey"] = tus.StorageKey,
    ["tusBadRejected"] = tusBadRejected,
    ["mpKey"] = mp.StorageKey,
    ["mpLargeKey"] = mpLarge.StorageKey,
    ["usagePlan"] = usage.GetProperty("plan").GetString(),
    ["dlqListLimit"] = dlqList.GetProperty("limit").GetString(),
    ["dlqListOffset"] = dlqList.GetProperty("offset").GetString(),
    ["dlqBadLimit"] = dlqBadLimit,
    ["dlqBadOffset"] = dlqBadOffset,
    ["dlqEntryPresent"] = dlqEntry.TryGetProperty("entry", out _),
    ["dlqReplayed"] = dlqReplay.GetProperty("replayed").GetBoolean(),
    ["dlqBlankId"] = dlqBlankId,
    ["dlqCleared"] = dlqClear.GetProperty("deleted").GetInt32(),
    ["signedUrl"] = signed.Url,
    ["whStdOk"] = FileFairyClient.VerifyWebhookSignature(whPayload, "v1,bad " + stdSig, whNow, whSecret, 300, "msg_cs_1"),
    ["whEmptySecret"] = FileFairyClient.VerifyWebhookSignature(whPayload, stdSig, whNow, "", 300, "msg_cs_1"),
    ["whNegTol"] = FileFairyClient.VerifyWebhookSignature(whPayload, stdSig, whNow, whSecret, -1, "msg_cs_1"),
}));
`,
          'utf8',
        );

        rec = createRecorder();
        const futureExp = Math.floor(Date.now() / 1000) + 600;
        const webhookNow = Math.floor(Date.now() / 1000);
        const webhookPayload = '{"event":"job.completed","jobId":"job_cs_1"}';
        const webhookSecret = 'whsec_cs_test_123';
        const stdSig = `v1,${crypto.createHmac('sha256', webhookSecret).update(`msg_cs_1.${webhookNow}.${webhookPayload}`).digest('base64')}`;

        const { stdout: buildOut } = await execFileAsync('dotnet', [
          'build',
          path.join(sdkCopyDir, 'FileFairy.Sdk.csproj'),
          '--nologo',
          '/warnaserror',
        ]);
        expect(buildOut).toMatch(/0 Warning\(s\)/);
        expect(buildOut).toMatch(/0 Error\(s\)/);

        const { stdout: runOut } = await execFileAsync('dotnet', [
          'run',
          '--project',
          path.join(driverDir, 'Driver.csproj'),
          '--',
          apiBaseUrl,
          foreignBaseUrl,
          API_KEY,
          String(futureExp),
          String(webhookNow),
          webhookPayload,
          webhookSecret,
          stdSig,
        ]);
        const parsed = JSON.parse(runOut.trim()) as Record<string, unknown>;
        expect(parsed).toMatchObject({
          syncIdem: 'idem-cs-1',
          graphJobId: 'job_graph_1',
          sameBytes: 'SAME-ORIGIN-DATA',
          foreignBytes: 'FOREIGN-ORIGIN-DATA',
          streamed: 'FOREIGN-ORIGIN-DATA',
          tusKey: 'uploads/tus_ok/doc.pdf',
          tusBadRejected: true,
          mpKey: 'uploads/mp_ok_1/final.bin',
          mpLargeKey: 'uploads/mp_ok_1/final.bin',
          usagePlan: 'pro',
          dlqListLimit: '10',
          dlqListOffset: '5',
          dlqBadLimit: true,
          dlqBadOffset: true,
          dlqEntryPresent: true,
          dlqReplayed: true,
          dlqBlankId: true,
          dlqCleared: 2,
          whStdOk: true,
          whEmptySecret: false,
          whNegTol: false,
        });
        expect(rec.graphJobPayloads[0]?.graph).toEqual({ nodes: {} });
        expect(rec.sameOriginDownloadAuths).toEqual([`Bearer ${API_KEY}`]);
        expect(rec.foreignDownloadAuths).toEqual([undefined, undefined]);
        expect(rec.presignedPutAuths).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
        const signedUrl = new URL(String(parsed.signedUrl));
        expect(
          verifySignedUrlSignature({
            baseId: 'su_cs_live',
            signingSecret: 'cs-secret-xyz',
            rawJobParam: signedUrl.searchParams.get('job'),
            signature: signedUrl.searchParams.get('s'),
            cacheKey: signedUrl.searchParams.get('cache_key'),
            exp: signedUrl.searchParams.get('exp'),
          }).ok
        ).toBe(true);
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }, 60_000);
  });
});
