import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as convertPost } from '../src/app/api/convert/route';
import { POST as batchPost } from '../src/app/api/convert/batch/route';
import { POST as queueJobsPost } from '../src/app/api/queue/jobs/route';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { createSessionToken } from '../src/lib/auth/session';
import { userStore } from '../src/lib/auth/user-store';

const BASE_URL = 'http://localhost:3000';
const CSV = 'name,score\nAlice,100\nBob,95\n';

async function sessionCookie(): Promise<Record<string, string>> {
  const email = `harden_${Date.now()}_${crypto.randomBytes(4).toString('hex')}@convert-hardening.test`;
  const user = userStore.sanitizeUser(await userStore.createUser({ email, name: 'Hardening', tier: 'paid', emailVerified: true }));
  return { Cookie: `easyconvert_session=${createSessionToken(user)}` };
}

function csvFile(name: string): File {
  return new File([CSV], name, { type: 'text/csv' });
}

async function batch(targetFormats: string | undefined): Promise<Response> {
  const form = new FormData();
  form.append('files', csvFile('scores.csv'));
  if (targetFormats !== undefined) form.append('targetFormats', targetFormats);
  return batchPost(new NextRequest(`${BASE_URL}/api/convert/batch`, { method: 'POST', headers: await sessionCookie(), body: form }));
}

describe('the targetFormats field of a batch conversion', () => {
  it.each(['null', '[]', '["json"]', '5', '"json"', 'true', '{"scores.csv":5}', '{"default":null}', '{"scores.csv":["json"]}'])(
    'answers 400 for %s, which is not an object of strings',
    async (raw) => {
      const res = await batch(raw);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('targetFormats');
    }
  );

  it('answers 400 for text that is not JSON, as before', async () => {
    const res = await batch('{not json');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid JSON for targetFormats map.');
  });

  it('takes the target of a file by its own name only, never from the prototype of the map', async () => {
    const form = new FormData();
    form.append('files', csvFile('constructor'));
    form.append('files', csvFile('scores.csv'));
    form.append('targetFormats', '{"scores.csv":"json"}');
    const res = await batchPost(new NextRequest(`${BASE_URL}/api/convert/batch`, { method: 'POST', headers: await sessionCookie(), body: form }));
    expect(res.status).not.toBe(500);
  });

  it('still converts with a map of strings, with none and with the default entry', async () => {
    for (const raw of ['{"scores.csv":"json"}', '{"default":"json"}', undefined]) {
      expect((await batch(raw)).status).toBe(200);
    }
  });
});

describe('the name that /api/v1/convert gives a stored result', () => {
  it('keeps one path leaf of the name the caller sent', async () => {
    const form = new FormData();
    form.append('file', csvFile('../../other-user/dir\\scores.csv'));
    form.append('targetFormat', 'json');
    const res = await v1ConvertPost(new NextRequest(`${BASE_URL}/api/v1/convert`, { method: 'POST', headers: await sessionCookie(), body: form }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.fileName).toBe('scores.json');
    expect(decodeURIComponent(body.downloadUrl)).toMatch(/^\/api\/storage\/file\/conversions\/[^/]+\/\d+_[0-9a-f]{12}_scores\.json$/);
  });
});

describe('compound .tar.* upload source detection across web, batch, and queue job routes', () => {
  it('routes .tar.zst and .tar.bz2 consistently across /api/convert, /api/convert/batch, and /api/queue/jobs', async () => {
    const cookie = await sessionCookie();
    const { tarFromMembers } = await import('../src/lib/conversions/archive-repack');
    const tarBuf = Buffer.concat(tarFromMembers([{ filename: 'hello.txt', isDirectory: false, data: Buffer.from('hello world\n') }]));
    const tarZst = (await dispatchConversion(tarBuf, 'tar', 'tar.zst', {}, 'bundle.tar')).buffer;
    const tarBz2 = (await dispatchConversion(tarBuf, 'tar', 'tar.bz2', {}, 'backup.tar')).buffer;

    // 1. /api/convert accepts bundle.tar.zst -> tar.gz (only tar.zst offers tar.gz, not raw zst)
    const convertForm = new FormData();
    convertForm.append('file', new File([new Uint8Array(tarZst)], 'bundle.tar.zst'));
    convertForm.append('targetFormat', 'tar.gz');
    const convertRes = await convertPost(new NextRequest(`${BASE_URL}/api/convert`, { method: 'POST', headers: cookie, body: convertForm }));
    expect(convertRes.status).toBe(200);

    // 2. /api/convert/batch plans backup.tar.bz2 -> zip and bundle.tar.zst -> tar.gz
    const batchForm = new FormData();
    batchForm.append('files', new File([new Uint8Array(tarBz2)], 'backup.tar.bz2'));
    batchForm.append('files', new File([new Uint8Array(tarZst)], 'bundle.tar.zst'));
    batchForm.append('targetFormats', JSON.stringify({ 'backup.tar.bz2': 'zip', 'bundle.tar.zst': 'tar.gz' }));
    const batchRes = await batchPost(new NextRequest(`${BASE_URL}/api/convert/batch`, { method: 'POST', headers: cookie, body: batchForm }));
    expect(batchRes.status).toBe(200);

    // 3. /api/queue/jobs accepts backup.tar.bz2 inline multipart and bundle.tar.zst -> tar.gz
    const qFormBz2 = new FormData();
    qFormBz2.append('file', new File([new Uint8Array(tarBz2)], 'backup.tar.bz2'));
    qFormBz2.append('targetFormat', 'zip');
    const qResBz2 = await queueJobsPost(new NextRequest(`${BASE_URL}/api/queue/jobs`, { method: 'POST', headers: cookie, body: qFormBz2 }));
    expect(qResBz2.status).toBe(200);

    const qFormZst = new FormData();
    qFormZst.append('file', new File([new Uint8Array(tarZst)], 'bundle.tar.zst'));
    qFormZst.append('targetFormat', 'tar.gz');
    const qResZst = await queueJobsPost(new NextRequest(`${BASE_URL}/api/queue/jobs`, { method: 'POST', headers: cookie, body: qFormZst }));
    expect(qResZst.status).toBe(200);

    // 4. /api/queue/jobs honours explicit sourceFormat when filename has no compound extension
    const qFormExplicit = new FormData();
    qFormExplicit.append('file', new File([new Uint8Array(tarBz2)], 'opaque.bin'));
    qFormExplicit.append('sourceFormat', 'tar.bz2');
    qFormExplicit.append('targetFormat', 'zip');
    const qResExplicit = await queueJobsPost(new NextRequest(`${BASE_URL}/api/queue/jobs`, { method: 'POST', headers: cookie, body: qFormExplicit }));
    expect(qResExplicit.status).toBe(200);
  }, 30_000);
});
