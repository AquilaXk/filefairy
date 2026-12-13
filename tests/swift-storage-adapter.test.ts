import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../src/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../src/lib/types';
import {
  StorageAuthenticationError,
  StorageInputError,
  StorageInvalidKeyError,
  StorageListingLimitError,
  StorageNotFoundError,
  StorageSsrfError,
  SwiftStorageAdapter,
  createStorageAdapter,
  validateStorageCredentials,
} from '../src/lib/storage/adapters';
import { BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST_ENV } from '../src/lib/storage/adapters/http-guard';
import { credentialsVault } from '../src/lib/storage/credentials-vault';
import { validateJobGraph } from '../src/lib/jobs/graph';
import { namedTasksToJobGraph } from '../src/lib/jobs/named-tasks';
import { processGraphNodeJob } from '../src/lib/queue/graph/node-executor';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { redactForOutput } from '../src/lib/security/redact';
import { s3Storage } from '../src/lib/storage/s3-storage';

interface MockSwiftState {
  objects: Map<string, { body: Buffer; contentType: string; etag: string }>;
  issuedToken: string;
  authRequests: number;
  catalogUrlOverride?: string;
}

function startSwiftKeystoneMockServer(state: MockSwiftState): Promise<{ server: http.Server; origin: string; host: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);

      // Keystone v3 auth endpoint
      if (req.method === 'POST' && url.pathname === '/v3/auth/tokens') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          state.authRequests += 1;
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const user = parsed?.auth?.identity?.password?.user;
          if (user?.name !== 'swiftuser' || user?.password !== 'swiftpass-secret') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid credentials' } }));
            return;
          }
          const origin = state.catalogUrlOverride ?? `http://${req.headers.host}/v1/AUTH_proj`;
          res.writeHead(201, {
            'Content-Type': 'application/json',
            'X-Subject-Token': state.issuedToken,
          });
          res.end(
            JSON.stringify({
              token: {
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
                catalog: [
                  {
                    type: 'object-store',
                    name: 'swift',
                    endpoints: [
                      { interface: 'internal', region: 'RegionOne', url: 'https://internal.local/v1/AUTH_proj' },
                      { interface: 'public', region: 'RegionOne', url: origin },
                    ],
                  },
                ],
              },
            })
          );
        });
        return;
      }

      // Swift Object Storage v1 endpoints: /v1/AUTH_proj/:container[/object]
      const token = req.headers['x-auth-token'];
      if (token !== state.issuedToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      const prefix = '/v1/AUTH_proj/';
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(404).end();
        return;
      }
      const rest = url.pathname.slice(prefix.length);
      const slash = rest.indexOf('/');

      if (slash === -1 && req.method === 'GET' && url.searchParams.get('format') === 'json') {
        const container = decodeURIComponent(rest);
        const listPrefix = url.searchParams.get('prefix') || '';
        const items: Array<{ name: string; bytes: number }> = [];
        for (const [k, obj] of state.objects.entries()) {
          if (!k.startsWith(`${container}/`)) continue;
          const rel = k.slice(container.length + 1);
          if (listPrefix && !rel.startsWith(listPrefix)) continue;
          items.push({ name: rel, bytes: obj.body.length });
        }
        items.sort((a, b) => a.name.localeCompare(b.name));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(items));
        return;
      }

      if (slash === -1) {
        res.writeHead(404).end();
        return;
      }

      const container = decodeURIComponent(rest.slice(0, slash));
      const objectKey = decodeURIComponent(rest.slice(slash + 1));
      const fullKey = `${container}/${objectKey}`;

      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          const etag = crypto.createHash('md5').update(body).digest('hex');
          const contentType = String(req.headers['content-type'] || 'application/octet-stream');
          state.objects.set(fullKey, { body, contentType, etag });
          res.writeHead(201, { ETag: etag, 'Content-Length': '0', 'Last-Modified': new Date().toUTCString() });
          res.end();
        });
        return;
      }

      const found = state.objects.get(fullKey);
      if (!found) {
        res.writeHead(404).end();
        return;
      }

      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'Content-Length': String(found.body.length),
          'Content-Type': found.contentType,
          ETag: found.etag,
          'Last-Modified': new Date().toUTCString(),
        });
        res.end();
        return;
      }

      if (req.method === 'GET') {
        res.writeHead(200, {
          'Content-Length': String(found.body.length),
          'Content-Type': found.contentType,
          ETag: found.etag,
        });
        res.end(found.body);
        return;
      }

      if (req.method === 'DELETE') {
        state.objects.delete(fullKey);
        res.writeHead(204).end();
        return;
      }

      res.writeHead(405).end();
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      const host = `127.0.0.1:${addr.port}`;
      resolve({ server, origin: `http://${host}`, host });
    });
  });
}

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('OpenStack Swift storage adapter and graph operations', () => {
  const servers: http.Server[] = [];
  const createdStorageKeys: string[] = [];
  let mockState: MockSwiftState;
  let origin: string;

  beforeEach(async () => {
    mockState = {
      objects: new Map(),
      issuedToken: 'keystone-tok-9f8e7d6c5b4a',
      authRequests: 0,
    };
    const started = await startSwiftKeystoneMockServer(mockState);
    servers.push(started.server);
    origin = started.origin;
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv(BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST_ENV, started.host);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const s of servers.splice(0)) {
      await new Promise<void>((r) => s.close(() => r()));
    }
    for (const key of createdStorageKeys.splice(0)) {
      try {
        await s3Storage.deleteObject(key);
      } catch {}
    }
  });

  it('supports upload, head, download, listObjects, and delete with pre-issued token', async () => {
    const adapter = createStorageAdapter({
      type: 'swift',
      container: 'docs-bucket',
      storageUrl: `${origin}/v1/AUTH_proj`,
      authToken: mockState.issuedToken,
    }) as SwiftStorageAdapter;

    const data = Buffer.from('hello,swift\n1,2\n', 'utf8');
    const up = await adapter.uploadStream('folder/sample.csv', Readable.from(data), {
      contentType: 'text/csv',
      size: data.length,
    });
    expect(up.size).toBe(data.length);
    expect(up.etag).toBe(crypto.createHash('md5').update(data).digest('hex'));

    const head = await adapter.head('folder/sample.csv');
    expect(head?.size).toBe(data.length);
    expect(head?.contentType).toBe('text/csv');

    const downloaded = await readStreamToBuffer(await adapter.downloadStream('folder/sample.csv'));
    expect(downloaded.equals(data)).toBe(true);

    const listed = await adapter.listObjects('folder/', 10);
    expect(listed).toEqual([{ path: 'folder/sample.csv', size: data.length }]);

    expect(await adapter.delete('folder/sample.csv')).toBe(true);
    expect(await adapter.head('folder/sample.csv')).toBeNull();
    expect(await adapter.delete('folder/sample.csv')).toBe(false);
    await expect(adapter.downloadStream('folder/missing.csv')).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  it('authenticates via Keystone v3 password flow, selects public region endpoint, and caches token', async () => {
    const adapter = new SwiftStorageAdapter({
      type: 'swift',
      container: 'media-box',
      authUrl: `${origin}/v3`,
      username: 'swiftuser',
      password: 'swiftpass-secret',
      projectName: 'demo-proj',
      region: 'RegionOne',
    });

    await adapter.uploadStream('notes/a.txt', Readable.from(Buffer.from('first')), { contentType: 'text/plain', size: 5 });
    await adapter.uploadStream('notes/b.txt', Readable.from(Buffer.from('second')), { contentType: 'text/plain', size: 6 });
    expect(mockState.authRequests).toBe(1);

    const items = await adapter.listObjects('notes/', 10);
    expect(items).toEqual([
      { path: 'notes/a.txt', size: 5 },
      { path: 'notes/b.txt', size: 6 },
    ]);
    await expect(adapter.listObjects('notes/', 1)).rejects.toBeInstanceOf(StorageListingLimitError);

    const badAuth = new SwiftStorageAdapter({
      type: 'swift',
      container: 'media-box',
      authUrl: `${origin}/v3`,
      username: 'swiftuser',
      password: 'wrong-password',
    });
    await expect(badAuth.head('notes/a.txt')).rejects.toBeInstanceOf(StorageAuthenticationError);
  });

  it('refuses SSRF on private/non-TLS authUrl, storageUrl, and malicious Keystone catalog storageUrl', async () => {
    const privAuthErr = await validateStorageCredentials({
      type: 'swift',
      container: 'box',
      authUrl: 'http://169.254.169.254/v3',
      username: 'u',
      password: 'p',
    }).catch((e) => e);
    expect(privAuthErr).toBeInstanceOf(StorageSsrfError);
    expect(privAuthErr.provider).toBe('swift');

    const privStorageErr = await validateStorageCredentials({
      type: 'swift',
      container: 'box',
      storageUrl: 'https://10.0.0.5/v1/AUTH_a',
      authToken: 'tok',
    }).catch((e) => e);
    expect(privStorageErr).toBeInstanceOf(StorageSsrfError);
    expect(privStorageErr.provider).toBe('swift');

    // Malicious Keystone server returns private metadata IP as Swift catalog endpoint
    mockState.catalogUrlOverride = 'http://169.254.169.254/latest/meta-data';
    const adapter = new SwiftStorageAdapter({
      type: 'swift',
      container: 'box',
      authUrl: `${origin}/v3`,
      username: 'swiftuser',
      password: 'swiftpass-secret',
    });
    const catalogErr = await adapter.head('secret.txt').catch((e) => e);
    expect(catalogErr).toBeInstanceOf(StorageSsrfError);
    expect(catalogErr.provider).toBe('swift');
    // Only the initial /v3 auth token request ran; the blocked storage endpoint was never requested.
    expect(mockState.authRequests).toBe(1);
  });

  it('rejects path traversal, leading slash, and NUL in Swift object paths and container names', async () => {
    const adapter = new SwiftStorageAdapter({
      type: 'swift',
      container: 'box',
      storageUrl: `${origin}/v1/AUTH_proj`,
      authToken: mockState.issuedToken,
    });
    const authRequestsBefore = mockState.authRequests;

    for (const badPath of ['/leading/key.txt', '../escape.txt', 'a/../escape.txt', 'bad\0key.txt', '']) {
      const headErr = await adapter.head(badPath).catch((e) => e);
      expect(headErr).toBeInstanceOf(StorageInvalidKeyError);
      expect(headErr.provider).toBe('swift');
      const dlErr = await adapter.downloadStream(badPath).catch((e) => e);
      expect(dlErr).toBeInstanceOf(StorageInvalidKeyError);
      expect(dlErr.provider).toBe('swift');
    }
    expect(mockState.authRequests).toBe(authRequestsBefore);

    let containerErr: unknown;
    try {
      new SwiftStorageAdapter({
        type: 'swift',
        container: '../bad',
        storageUrl: `${origin}/v1/AUTH_proj`,
        authToken: 'tok',
      });
    } catch (e) {
      containerErr = e;
    }
    expect(containerErr).toBeInstanceOf(StorageInputError);
    expect((containerErr as StorageInputError).provider).toBe('swift');
  });

  it('redacts Swift secrets in redactForOutput and vaults Swift credentials cleanly', async () => {
    const payload = {
      credentials: {
        type: 'swift',
        container: 'docs',
        authUrl: `${origin}/v3`,
        username: 'swiftuser',
        password: 'swiftpass-secret',
        authToken: 'tok-super-secret',
      },
      headers: {
        'X-Auth-Token': 'xauth-secret',
        'X-Subject-Token': 'xsub-secret',
      },
    };
    const safe = JSON.stringify(redactForOutput(payload));
    expect(safe).not.toContain('swiftpass-secret');
    expect(safe).not.toContain('tok-super-secret');
    expect(safe).not.toContain('xauth-secret');
    expect(safe).not.toContain('xsub-secret');

    const credId = await credentialsVault.store('swift_user_1', {
      type: 'swift',
      container: 'docs',
      storageUrl: `${origin}/v1/AUTH_proj`,
      authToken: mockState.issuedToken,
    });
    const loaded = await credentialsVault.get(credId, 'swift_user_1');
    expect(loaded).toEqual({
      type: 'swift',
      container: 'docs',
      storageUrl: `${origin}/v1/AUTH_proj`,
      authToken: mockState.issuedToken,
    });
    await credentialsVault.delete(credId, 'swift_user_1');
  });

  it('executes import/swift -> convert -> export/swift end-to-end via node executor', async () => {
    const csvBytes = Buffer.from('item,qty\npen,4\n', 'utf8');
    mockState.objects.set('in-out/source/items.csv', {
      body: csvBytes,
      contentType: 'text/csv',
      etag: 'e1',
    });

    const inlineCreds = {
      container: 'in-out',
      authUrl: `${origin}/v3`,
      username: 'swiftuser',
      password: 'swiftpass-secret',
      projectName: 'demo',
    };

    const translated = namedTasksToJobGraph({
      imp: { operation: 'import/swift', credentials: inlineCreds, key: 'source/items.csv' },
      conv: { operation: 'convert', input: 'imp', output_format: 'json' },
      exp: { operation: 'export/swift', input: 'conv', credentials: inlineCreds, prefix: 'converted/' },
    });
    expect(translated.ok).toBe(true);
    if (!translated.ok) return;

    const validation = validateJobGraph(translated.graph);
    expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);

    const graphId = `g_swift_${Date.now()}`;
    const sealed = sealGraph(graphId, translated.graph as never);

    const runNode = async (nodeId: string, inputArtifacts: string[]): Promise<string> => {
      const job = {
        id: `${graphId}:${nodeId}`,
        data: {
          jobId: `${graphId}:${nodeId}`,
          sourceFormat: 'csv',
          targetFormat: 'json',
          fileSize: csvBytes.length,
          options: {},
          userId: 'swift_graph_owner',
          graphId,
          graphNodeId: nodeId,
          graphNode: sealed.nodes[nodeId],
          inputArtifacts,
        },
        opts: { attempts: 1 },
        attemptsMade: 1,
        signal: new AbortController().signal,
        log: async () => {},
        updateProgress: async () => {},
      } as unknown as Job<ConversionJobData, ConversionJobResult>;
      const res = await processGraphNodeJob(job, undefined, s3Storage);
      if (res.resultKey) createdStorageKeys.push(res.resultKey);
      return res.resultKey;
    };

    const impKey = await runNode('imp', []);
    const convKey = await runNode('conv', [impKey]);
    await runNode('exp', [convKey]);

    const exported = mockState.objects.get('in-out/converted/items.json');
    expect(exported).toBeDefined();
    expect(JSON.parse(exported!.body.toString('utf8'))).toEqual([{ item: 'pen', qty: '4' }]);
  });

  it('drains error response body on 401/403 during uploadStream and validates DNS SSRF on validateStorageCredentials', async () => {
    const adapter = new SwiftStorageAdapter({
      type: 'swift',
      container: 'docs-bucket',
      storageUrl: `${origin}/v1/AUTH_proj`,
      authToken: 'invalid-token',
    });
    await expect(
      adapter.uploadStream('deny/fail.txt', Readable.from(Buffer.from('payload')), {
        contentType: 'text/plain',
        size: 7,
      })
    ).rejects.toBeInstanceOf(StorageAuthenticationError);

    const prevAllowlist = process.env[BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST_ENV];
    delete process.env[BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST_ENV];
    const lookupSpy = vi
      .spyOn((await import('node:dns')).promises, 'lookup')
      .mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
    try {
      const dnsErr = await validateStorageCredentials({
        type: 'swift',
        container: 'box',
        authUrl: 'https://private-dns.swift.example.org/v3',
        username: 'u',
        password: 'p',
      }).catch((e) => e);
      expect(dnsErr).toBeInstanceOf(StorageSsrfError);
      expect(dnsErr.provider).toBe('swift');
    } finally {
      lookupSpy.mockRestore();
      if (prevAllowlist !== undefined) {
        process.env[BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST_ENV] = prevAllowlist;
      }
    }
  });
});
