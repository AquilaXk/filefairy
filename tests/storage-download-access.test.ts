import { describe, it, expect, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { GET as downloadRoute } from '../src/app/api/storage/file/[...key]/route';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { storageProvider } from '../src/lib/storage';
import { mayUseStorageKeyAsJobInput, resolveObjectOwnership } from '../src/lib/api-keys/owner-access';
import { classifyStorageKey } from '../src/lib/storage/key-namespace';
import { getRetentionLedger } from '../src/lib/storage/retention-ledger';
import { conversionQueue } from '../src/lib/queue/conversion-queue';
import { graphScheduler } from '../src/lib/queue/graph';
import { nodeOutputKey, sanitizeNodeOutputFilename, sealGraph } from '../src/lib/queue/graph/node-jobs';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { anonymousUserId } from '../src/lib/auth/anonymous-identity';
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import type { User } from '../src/lib/auth/types';
import type { ConversionJobData } from '../src/lib/types';

const BASE_URL = 'http://localhost:3000';
const ONE_HOUR_MS = 60 * 60 * 1000;
// Ten ASCII digits: every byte value equals its offset, so expected slices are readable literals.
const FIXTURE = Buffer.from('0123456789', 'ascii');
const FIXTURE_SIZE = 10;
const MIME_TYPE = 'text/plain';

const createdKeys: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of createdKeys.splice(0)) {
    storageProvider.deleteObject(key);
  }
});

function uniqueSuffix(): string {
  return `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

async function createUser(label: string): Promise<User> {
  const email = `${label}_${uniqueSuffix()}@storage-download.test`;
  return userStore.sanitizeUser(await userStore.createUser({ email, name: label, tier: 'paid' }));
}

async function storeObject(key: string, buffer: Buffer = FIXTURE, filename = 'result.txt'): Promise<string> {
  await storageProvider.saveObject(key, buffer, MIME_TYPE, filename, ONE_HOUR_MS);
  createdKeys.push(key);
  return key;
}

function jobData(userId?: string): ConversionJobData {
  return {
    jobId: '',
    originalFilename: 'owner-check.csv',
    sourceFormat: 'csv',
    targetFormat: 'json',
    fileSize: 7,
    options: {},
    inputBufferBase64: Buffer.from('a,b\n1,2').toString('base64'),
    userId,
  };
}

/** Calls the real route the way a client follows a `downloadUrl` (`/api/storage/file/<encodeURIComponent(key)>`). */
function download(key: string, headers: Record<string, string> = {}): Promise<Response> {
  const encodedKey = encodeURIComponent(key);
  const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodedKey}`, { headers });
  return downloadRoute(req, { params: Promise.resolve({ key: [encodedKey] }) });
}

function sessionHeaders(user: User): Record<string, string> {
  return { Cookie: `easyconvert_session=${createSessionToken(user)}` };
}

function bearerHeaders(secretKey: string): Record<string, string> {
  return { Authorization: `Bearer ${secretKey}` };
}

async function bodyBytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

function notFoundBody(key: string): { success: false; error: string } {
  return { success: false, error: `Object not found for key: "${key}"` };
}

describe('/api/storage/file owner access (#249)', () => {
  it('serves a conversions/<userId> object to its owner session with the exact bytes', async () => {
    const alice = await createUser('dl_alice');
    const key = await storeObject(`conversions/${alice.id}/${uniqueSuffix()}_result.txt`);

    const res = await download(key, sessionHeaders(alice));
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString('hex')).toBe(FIXTURE.toString('hex'));
  });

  it('answers a key outside the namespaces of stored files with the missing-object 404 before it reads storage or the ledger', async () => {
    const stat = vi.spyOn(storageProvider, 'stat');
    const ledger = vi.spyOn(getRetentionLedger(), 'get');
    const receipt = `upload-completion/${crypto.createHash('sha256').update('some-upload-id').digest('hex')}`;

    for (const key of [receipt, '.retention/record.json', 'conversions/no-file-name', 'tus:session:abc']) {
      const res = await download(key);

      expect(res.status, key).toBe(404);
      expect(await res.json(), key).toEqual(notFoundBody(key));
    }
    expect(stat).not.toHaveBeenCalled();
    expect(ledger).not.toHaveBeenCalled();
  });

  it('serves an intermediate/<graph>/<node>/ key to whoever holds its URL, as the downloadUrl of a graph node advertises', async () => {
    const stranger = await createUser('dl_stranger');
    const graphId = `graph_${uniqueSuffix()}`;
    await graphScheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        nodes: {
          upload: { op: 'import.upload', storageKey: 'uploads/src.txt' },
          conv: { op: 'convert', input: 'upload', targetFormat: 'json' },
        },
      }),
      { ownerUserId: anonymousUserId('203.0.113.10') }
    );
    const key = await storeObject(`intermediate/${graphId}/node_1/out.txt`);

    const anonymous = await download(key);
    const signedIn = await download(key, sessionHeaders(stranger));

    for (const res of [anonymous, signedIn]) {
      expect(res.status).toBe(200);
      expect((await bodyBytes(res)).toString('hex')).toBe(FIXTURE.toString('hex'));
    }
  });

  it('resolves the keys the server writes and no other, and fails closed on unregistered intermediate keys', async () => {
    const stranger = await createUser('dl_job_input');
    const key = await storeObject(`intermediate/graph_missing_${uniqueSuffix()}/node_1/out.txt`);

    expect(classifyStorageKey(key)).toEqual({ namespace: 'intermediate' });
    expect(await resolveObjectOwnership(key)).toEqual({ resolved: false });
    expect((await download(key)).status).toBe(404);
    expect(await mayUseStorageKeyAsJobInput(key, stranger.id)).toBe(false);
    for (const unknown of ['intermediate/graph/out.txt', 'intermediate/graph/node', 'tus:session:abc', 'uploads', '.retention/record.json']) {
      expect(classifyStorageKey(unknown), unknown).toEqual({ namespace: 'other' });
      expect(await resolveObjectOwnership(unknown), unknown).toEqual({ resolved: false });
    }
  });

  it('never reads a stored object of another namespace through a key that climbs out of uploads/, plain or encoded', async () => {
    const owner = await createUser('dl_climb_owner');
    const secret = await storeObject(`conversions/${owner.id}/${uniqueSuffix()}_secret.txt`);
    const stat = vi.spyOn(storageProvider, 'stat');
    const climbing = `uploads/../${secret}`;

    const plain = await download(climbing);
    const encodedSlash = await downloadRoute(new NextRequest(`${BASE_URL}/api/storage/file/${climbing.replace(/\//g, '%2F')}`), {
      params: Promise.resolve({ key: [climbing.replace(/\//g, '%2F')] }),
    });
    const encodedDots = await downloadRoute(new NextRequest(`${BASE_URL}/api/storage/file/uploads/%2e%2e/${secret}`), {
      params: Promise.resolve({ key: ['uploads', '%2e%2e', ...secret.split('/')] }),
    });

    for (const res of [plain, encodedSlash, encodedDots]) {
      expect(res.status).toBe(404);
    }
    expect(stat.mock.calls.map(([asked]) => asked)).not.toContain(secret);
    expect(stat).not.toHaveBeenCalled();
  });

  it('answers other users and anonymous callers with the missing-object 404 body', async () => {
    const alice = await createUser('dl_alice');
    const bob = await createUser('dl_bob');
    const key = await storeObject(`conversions/${alice.id}/${uniqueSuffix()}_result.txt`);

    const bobRes = await download(key, sessionHeaders(bob));
    expect(bobRes.status).toBe(404);
    expect(await bobRes.json()).toEqual(notFoundBody(key));

    const anonymousRes = await download(key);
    expect(anonymousRes.status).toBe(404);
    expect(await anonymousRes.json()).toEqual(notFoundBody(key));

    const bobAdminKey = await redisKeyStore.generateApiKey(bob.id, 'Bob admin', { scopes: ['*'] });
    const bobKeyRes = await download(key, bearerHeaders(bobAdminKey.secretKey));
    expect(bobKeyRes.status).toBe(404);
    expect(await bobKeyRes.json()).toEqual(notFoundBody(key));

    const missingKey = `conversions/${alice.id}/${uniqueSuffix()}_never-stored.txt`;
    const missingRes = await download(missingKey, sessionHeaders(alice));
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual(notFoundBody(missingKey));
  });

  it('requires the storage:download scope on the owner API key', async () => {
    const alice = await createUser('dl_alice');
    const key = await storeObject(`conversions/${alice.id}/${uniqueSuffix()}_result.txt`);

    const readKey = await redisKeyStore.generateApiKey(alice.id, 'Alice read', { scopes: ['convert:read'] });
    const readRes = await download(key, bearerHeaders(readKey.secretKey));
    expect(readRes.status).toBe(403);
    expect((await readRes.json()).error).toBe("Forbidden: API key lacks required scope 'storage:download'");

    const downloadKey = await redisKeyStore.generateApiKey(alice.id, 'Alice download', { scopes: ['storage:download'] });
    const downloadRes = await download(key, bearerHeaders(downloadKey.secretKey));
    expect(downloadRes.status).toBe(200);
    expect((await bodyBytes(downloadRes)).toString('hex')).toBe(FIXTURE.toString('hex'));
  });

  it('applies the job owner to results/<jobId> objects', async () => {
    const alice = await createUser('dl_alice');
    const bob = await createUser('dl_bob');
    const job = await conversionQueue.add('convert', jobData(alice.id));
    const key = await storeObject(`results/${job.id}/result.json`);

    const ownerRes = await download(key, sessionHeaders(alice));
    expect(ownerRes.status).toBe(200);
    expect((await bodyBytes(ownerRes)).toString('hex')).toBe(FIXTURE.toString('hex'));

    const bobRes = await download(key, sessionHeaders(bob));
    expect(bobRes.status).toBe(404);
    expect(await bobRes.json()).toEqual(notFoundBody(key));

    const anonymousRes = await download(key);
    expect(anonymousRes.status).toBe(404);
    expect(await anonymousRes.json()).toEqual(notFoundBody(key));
  });

  it('keeps capability-URL access for anonymous job results', async () => {
    const job = await conversionQueue.add('convert', jobData(undefined));
    const key = await storeObject(`results/${job.id}/result.json`);

    const res = await download(key);
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString('hex')).toBe(FIXTURE.toString('hex'));
  });

  it('hides results whose job record cannot be found behind the missing-object 404', async () => {
    const key = await storeObject(`results/job_0_${crypto.randomBytes(16).toString('hex')}/result.json`);

    const res = await download(key);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(notFoundBody(key));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('fails closed for an owned result when the job lookup comes back empty', async () => {
    const alice = await createUser('dl_alice');
    const job = await conversionQueue.add('convert', jobData(alice.id));
    const key = await storeObject(`results/${job.id}/result.json`);
    // The distributed adapter answers a swallowed Redis error with undefined, like a missing job.
    const getJob = vi.spyOn(conversionQueue, 'getJob').mockResolvedValue(undefined);

    const ownerRes = await download(key, sessionHeaders(alice));
    expect(getJob).toHaveBeenCalledWith(job.id);
    expect(ownerRes.status).toBe(404);
    expect(await ownerRes.json()).toEqual(notFoundBody(key));

    const anonymousRes = await download(key);
    expect(anonymousRes.status).toBe(404);
    expect(await anonymousRes.json()).toEqual(notFoundBody(key));
  });

  it('resolves results/<graphId>/<nodeId>/<index>/<name> ownership from graphScheduler and sanitizes nodeOutputKey filenames', async () => {
    const alice = await createUser('dl_graph_alice');
    const bob = await createUser('dl_graph_bob');
    const graphId = `graph_${uniqueSuffix()}`;
    await graphScheduler.initGraph(
      graphId,
      sealGraph(graphId, {
        nodes: {
          upload: { op: 'import.upload', storageKey: 'uploads/src.txt' },
          conv: { op: 'convert', input: 'upload', targetFormat: 'json' },
        },
      }),
      { ownerUserId: alice.id }
    );

    const key = await storeObject(nodeOutputKey('results', graphId, 'conv', 0, '../../secret/evil\r\nname.json'));
    expect(key).toBe(`results/${graphId}/conv/0/evil_name.json`);
    expect(sanitizeNodeOutputFilename('..')).toBe('output.bin');
    expect(sanitizeNodeOutputFilename('\r\n\0')).toBe('output.bin');
    expect(sanitizeNodeOutputFilename('.pdf')).toBe('output.bin');
    expect(sanitizeNodeOutputFilename('.tar.gz')).toBe('output.bin');
    expect(sanitizeNodeOutputFilename('....pdf')).toBe('output.bin');
    expect(sanitizeNodeOutputFilename(`${'_'.repeat(255)}a`)).toBe('output.bin');
    expect(sanitizeNodeOutputFilename('a/b\\c.txt')).toBe('c.txt');
    expect(sanitizeNodeOutputFilename(`${'a'.repeat(260)}.pdf`)).toBe(`${'a'.repeat(251)}.pdf`);
    expect(sanitizeNodeOutputFilename(`${'a'.repeat(260)}.tar.gz`)).toBe(`${'a'.repeat(248)}.tar.gz`);

    const ownerRes = await download(key, sessionHeaders(alice));
    expect(ownerRes.status).toBe(200);
    expect((await bodyBytes(ownerRes)).toString('hex')).toBe(FIXTURE.toString('hex'));

    const bobRes = await download(key, sessionHeaders(bob));
    expect(bobRes.status).toBe(404);
    expect(await bobRes.json()).toEqual(notFoundBody(key));

    const anonymousRes = await download(key);
    expect(anonymousRes.status).toBe(404);
    expect(await anonymousRes.json()).toEqual(notFoundBody(key));
  });

  it('restricts uploads/<userId>/... keys to their owner while preserving capability uploads', async () => {
    const alice = await createUser('dl_upload_alice');
    const bob = await createUser('dl_upload_bob');
    const uuidUploadKey = await storeObject(`uploads/${alice.id}/${uniqueSuffix()}_staged.txt`);
    const syntheticUserId = `user_${uniqueSuffix()}`;
    const syntheticUploadKey = await storeObject(`uploads/${syntheticUserId}/staged.txt`);
    const capabilityKeys = [
      await storeObject(`uploads/${uniqueSuffix()}_cap.txt`),
      await storeObject('uploads/x/in.txt'),
      await storeObject('uploads/u1/scan.txt'),
    ];

    expect((await download(uuidUploadKey, sessionHeaders(alice))).status).toBe(200);
    expect((await download(uuidUploadKey, sessionHeaders(bob))).status).toBe(404);
    expect((await download(uuidUploadKey)).status).toBe(404);
    expect(classifyStorageKey(`uploads/${alice.id}/line1\nline2.txt`)).toEqual({
      namespace: 'user-upload',
      userId: alice.id,
    });
    expect(await resolveObjectOwnership(syntheticUploadKey)).toEqual({ resolved: true, ownerUserId: syntheticUserId });
    expect(await mayUseStorageKeyAsJobInput(syntheticUploadKey, syntheticUserId)).toBe(true);
    expect(await mayUseStorageKeyAsJobInput(syntheticUploadKey, bob.id)).toBe(false);
    expect(await mayUseStorageKeyAsJobInput(syntheticUploadKey, undefined)).toBe(false);

    for (const capKey of capabilityKeys) {
      expect((await download(capKey)).status).toBe(200);
      expect((await download(capKey, sessionHeaders(bob))).status).toBe(200);
    }
  });

  it('enforces graph ownership on intermediate/<graphId>/<nodeId>/... for downloads and follow-up job inputs', async () => {
    const alice = await createUser('dl_inter_alice');
    const bob = await createUser('dl_inter_bob');
    const ownedGraphId = `graph_owned_${uniqueSuffix()}`;
    await graphScheduler.initGraph(
      ownedGraphId,
      sealGraph(ownedGraphId, {
        nodes: {
          upload: { op: 'import.upload', storageKey: 'uploads/src.txt' },
          conv: { op: 'convert', input: 'upload', targetFormat: 'json' },
        },
      }),
      { ownerUserId: alice.id }
    );
    const ownedInterKey = await storeObject(`intermediate/${ownedGraphId}/conv/out.txt`);

    expect((await download(ownedInterKey, sessionHeaders(alice))).status).toBe(200);
    expect((await download(ownedInterKey, sessionHeaders(bob))).status).toBe(404);
    expect((await download(ownedInterKey)).status).toBe(404);
    expect(await mayUseStorageKeyAsJobInput(ownedInterKey, alice.id)).toBe(true);
    expect(await mayUseStorageKeyAsJobInput(ownedInterKey, bob.id)).toBe(false);
    expect(await mayUseStorageKeyAsJobInput(ownedInterKey, undefined)).toBe(false);

    await graphScheduler.cancelGraph(ownedGraphId, 'cancelled for test');
    expect(await resolveObjectOwnership(ownedInterKey)).toEqual({ resolved: false });
    expect((await download(ownedInterKey, sessionHeaders(alice))).status).toBe(404);
    expect(await mayUseStorageKeyAsJobInput(ownedInterKey, alice.id)).toBe(false);

    const anonGraphId = `graph_anon_${uniqueSuffix()}`;
    await graphScheduler.initGraph(
      anonGraphId,
      sealGraph(anonGraphId, {
        nodes: {
          upload: { op: 'import.upload', storageKey: 'uploads/src.txt' },
          conv: { op: 'convert', input: 'upload', targetFormat: 'json' },
        },
      }),
      { ownerUserId: anonymousUserId('203.0.113.40') }
    );
    const anonInterKey = await storeObject(`intermediate/${anonGraphId}/conv/out.txt`);

    expect((await download(anonInterKey)).status).toBe(200);
    expect((await download(anonInterKey, sessionHeaders(bob))).status).toBe(200);
    expect(await mayUseStorageKeyAsJobInput(anonInterKey, anonymousUserId('198.51.100.1'))).toBe(true);
    expect(await mayUseStorageKeyAsJobInput(anonInterKey, bob.id)).toBe(true);
  });
});

describe('/api/storage/file response headers (#249)', () => {
  it('marks owner downloads private, no-store, and nosniff', async () => {
    const alice = await createUser('dl_alice');
    const key = await storeObject(`conversions/${alice.id}/${uniqueSuffix()}_result.txt`);

    const res = await download(key, sessionHeaders(alice));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('etag')).toBe((await storageProvider.getObject(key))?.etag);
    expect(res.headers.get('content-length')).toBe(String(FIXTURE_SIZE));
    expect(res.headers.get('content-type')).toBe(MIME_TYPE);
  });

  it('marks anonymous capability downloads private and no-store as well', async () => {
    const job = await conversionQueue.add('convert', jobData(undefined));
    const key = await storeObject(`results/${job.id}/result.json`);

    const res = await download(key);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('keeps a hidden object 404 out of shared caches', async () => {
    const alice = await createUser('dl_alice');
    const key = await storeObject(`conversions/${alice.id}/${uniqueSuffix()}_result.txt`);

    const res = await download(key);
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('strips CR, LF, and quotes from the Content-Disposition filename', async () => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_report.txt`, FIXTURE, 're"port\r\nX-Injected: 1.txt');

    const res = await download(key);
    expect(res.status).toBe(200);
    const disposition = res.headers.get('content-disposition');
    expect(disposition).toBe(`attachment; filename="reportX-Injected: 1.txt"; filename*=UTF-8''reportX-Injected%3A%201.txt`);
    expect(res.headers.get('x-injected')).toBeNull();
  });

  it('encodes non-ASCII filenames with an RFC 5987 filename* and an ASCII fallback', async () => {
    const filename = '변환 결과.pdf';
    const key = await storeObject(`uploads/${uniqueSuffix()}_korean.pdf`, FIXTURE, filename);

    const res = await download(key);
    expect(res.status).toBe(200);
    const disposition = res.headers.get('content-disposition') ?? '';
    expect(disposition).toBe(
      `attachment; filename="__ __.pdf"; filename*=UTF-8''%EB%B3%80%ED%99%98%20%EA%B2%B0%EA%B3%BC.pdf`
    );
    const extValue = disposition.split("filename*=UTF-8''")[1];
    expect(decodeURIComponent(extValue)).toBe(filename);
  });

  it('drops lone UTF-16 surrogates instead of failing to encode the filename', async () => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_surrogate.txt`, FIXTURE, 'bad\ud800name.txt');

    const res = await download(key);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="badname.txt"; filename*=UTF-8''badname.txt`);
  });

  it("percent-encodes the characters RFC 5987 excludes from attr-char (' ( ) *)", async () => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_marks.txt`, FIXTURE, "a'b(c)*.txt");

    const res = await download(key);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="a'b(c)*.txt"; filename*=UTF-8''a%27b%28c%29%2A.txt`
    );
  });
});


describe('/api/storage/file Range requests per RFC 9110 (#249)', () => {
  const partialCases: Array<{ range: string; body: string; contentRange: string }> = [
    { range: 'bytes=0-3', body: '0123', contentRange: 'bytes 0-3/10' },
    { range: 'bytes=-2', body: '89', contentRange: 'bytes 8-9/10' },
    { range: 'bytes=5-', body: '56789', contentRange: 'bytes 5-9/10' },
    { range: 'bytes=3-100', body: '3456789', contentRange: 'bytes 3-9/10' },
    { range: 'bytes=-100', body: '0123456789', contentRange: 'bytes 0-9/10' },
    { range: 'Bytes=2-2', body: '2', contentRange: 'bytes 2-2/10' },
  ];

  it.each(partialCases)('answers $range with 206 and exactly the requested bytes', async ({ range, body, contentRange }) => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_range.txt`);

    const res = await download(key, { Range: range });
    expect(res.status).toBe(206);
    const bytes = await bodyBytes(res);
    expect(bytes.toString('ascii')).toBe(body);
    const [, first, last] = /^bytes (\d+)-(\d+)\/10$/.exec(contentRange) ?? [];
    expect(bytes.toString('hex')).toBe(FIXTURE.subarray(Number(first), Number(last) + 1).toString('hex'));
    expect(res.headers.get('content-range')).toBe(contentRange);
    expect(res.headers.get('content-length')).toBe(String(body.length));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
  });

  const unsatisfiableRanges = ['bytes=10-', 'bytes=abc', 'bytes=abc-', 'bytes=4-2', 'bytes=-0', 'bytes=', 'bytes=1-2-3', '=0-3'];

  it.each(unsatisfiableRanges)('rejects %s with 416 and Content-Range: bytes */10', async (range) => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_range.txt`);

    const res = await download(key, { Range: range });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */10');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  const ignoredRanges = ['bytes=0-1,3-4', 'items=0-3'];

  it.each(ignoredRanges)('ignores %s and returns the full 200 body', async (range) => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_range.txt`);

    const res = await download(key, { Range: range });
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString('hex')).toBe(FIXTURE.toString('hex'));
    expect(res.headers.get('content-range')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(FIXTURE_SIZE));
  });

  it('rejects an int-range on an empty object and serves a suffix range as the full empty body', async () => {
    const key = await storeObject(`uploads/${uniqueSuffix()}_empty.txt`, Buffer.alloc(0));

    const intRangeRes = await download(key, { Range: 'bytes=0-' });
    expect(intRangeRes.status).toBe(416);
    expect(intRangeRes.headers.get('content-range')).toBe('bytes */0');

    const suffixRes = await download(key, { Range: 'bytes=-5' });
    expect(suffixRes.status).toBe(200);
    expect((await bodyBytes(suffixRes)).length).toBe(0);
    expect(suffixRes.headers.get('content-range')).toBeNull();
  });
});

describe('/api/storage/file key decoding (#249)', () => {
  /** Next.js decodes each catch-all segment before the handler runs, so params carry the decoded key. */
  function downloadAsNextRoutes(key: string, headers: Record<string, string> = {}): Promise<Response> {
    const req = new NextRequest(`${BASE_URL}/api/storage/file/${encodeURIComponent(key)}`, { headers });
    return downloadRoute(req, { params: Promise.resolve({ key: key.split('/') }) });
  }

  it('serves an owned file whose key contains a literal percent sign', async () => {
    const owner = await createUser('percent_owner');
    const key = await storeObject(`conversions/${owner.id}/${uniqueSuffix()}_Q3 50% off.pdf`);

    const res = await downloadAsNextRoutes(key, sessionHeaders(owner));
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString('hex')).toBe(FIXTURE.toString('hex'));
  });

  it('answers a key that is not valid percent-encoding with the missing-object 404, not a server error', async () => {
    const malformedKey = '%E0%A4%A';
    const req = new NextRequest(`${BASE_URL}/api/storage/file/${malformedKey}`);

    const res = await downloadRoute(req, { params: Promise.resolve({ key: [malformedKey] }) });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(notFoundBody(malformedKey));
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('/api/storage/file OpenAPI contract (#249)', () => {
  it('documents owner-only access, ranges, and the storage:download scope', async () => {
    const spec = await (await getOpenApiSpec()).json();
    const operation = spec.paths['/api/storage/file/{key}']?.get;

    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(['200', '206', '403', '404', '410', '416', '429']);
    expect(operation.security).toEqual([
      { ApiKeyAuth: ['storage:download'] },
      { BearerAuth: ['storage:download'] },
      {},
    ]);
    expect(operation.parameters.map((param: { in: string; name: string }) => `${param.in}:${param.name}`)).toEqual([
      'path:key',
      'header:Range',
    ]);
    expect(Object.keys(operation.responses['206'].headers).sort()).toEqual(['Content-Range']);
    expect(Object.keys(operation.responses['416'].headers).sort()).toEqual(['Content-Range']);
  });
});
