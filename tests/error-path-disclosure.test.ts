import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { POST as jobsRoute } from '../src/app/api/v1/jobs/route';
import { POST as multipartPost } from '../src/app/api/storage/multipart/route';
import { s3Storage } from '../src/lib/storage/s3-storage';
import { globalSharedObjects } from '../src/lib/storage/shared-store';

const PDF_PAYLOAD = Buffer.from('%PDF-1.4 test content payload');
import { userStore } from '../src/lib/auth/user-store';
import { createSessionToken } from '../src/lib/auth/session';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import type { User } from '../src/lib/auth/types';
import { captureServerLogs } from './helpers/log-capture';

describe('Security: Error Path Disclosure Prevention', () => {
  let testUser: User;
  let secretKey: string;
  const createdKeys: string[] = [];

  beforeEach(async () => {
    testUser = await userStore.createUser({
      name: 'Path Leak Tester',
      email: `path_leak_${Date.now()}_${Math.random().toString(36).substring(7)}@test.com`,
      tier: 'paid',
    });
    const keyResult = await redisKeyStore.generateApiKey(testUser.id, 'Path Leak Key', {
      scopes: ['convert:write'],
    });
    secretKey = keyResult.secretKey;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of createdKeys.splice(0)) {
      s3Storage.deleteObject(key);
    }
  });

  it('does not leak disk path in error response when stored file is missing from disk', async () => {
    const logs = captureServerLogs();

    // 1. Create a multipart upload belonging to testUser
    const init = await s3Storage.initiateMultipartUpload(
      'document.pdf',
      'application/pdf',
      PDF_PAYLOAD.length,
      testUser.id
    );
    await s3Storage.uploadPart(init.uploadId, 1, PDF_PAYLOAD);
    const complete = await s3Storage.completeMultipartUpload(init.uploadId);
    createdKeys.push(complete.key);

    const stored = s3Storage.getObject(complete.key);
    expect(stored).toBeDefined();
    expect(stored?.filePath).toBeDefined();
    const diskPath = stored!.filePath!;
    expect(fs.existsSync(diskPath)).toBe(true);

    // 2. Delete the physical file from disk to simulate missing disk file
    fs.unlinkSync(diskPath);
    expect(fs.existsSync(diskPath)).toBe(false);

    // 3. Request a job with the storage key
    const req = new NextRequest('http://localhost:3000/api/v1/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secretKey}`,
      },
      body: JSON.stringify({
        storageKey: complete.key,
        targetFormat: 'docx',
      }),
    });

    const res = await jobsRoute(req);
    expect(res.status).toBe(400);

    const rawBody = await res.text();
    const json = JSON.parse(rawBody);

    // 4. Assert generic safe error message
    expect(json.detail).toBe('Stored object is unavailable.');

    // 5. Assert disk paths, tmpdir, and system directories are NOT disclosed
    expect(rawBody).not.toContain(diskPath);
    expect(rawBody).not.toContain(os.tmpdir());
    expect(rawBody).not.toMatch(/\/Volumes|\/Users|\/tmp\/|\/var\//);

    // 6. Assert the failure was logged securely with the host disk path masked
    const errorMessages = logs.messages('error');
    expect(errorMessages.some((msg) => msg.includes('Storage file missing on disk:'))).toBe(true);
    expect(logs.serialized('error').join('\n')).not.toContain(diskPath);
  });

  it('does not leak disk path in error response when stored path is a directory instead of a regular file', async () => {
    const logs = captureServerLogs();

    // Create a stored object whose filePath points to a directory
    const init = await s3Storage.initiateMultipartUpload(
      'directory_spoof.pdf',
      'application/pdf',
      PDF_PAYLOAD.length,
      testUser.id
    );
    await s3Storage.uploadPart(init.uploadId, 1, PDF_PAYLOAD);
    const complete = await s3Storage.completeMultipartUpload(init.uploadId);
    createdKeys.push(complete.key);

    const stored = s3Storage.getObject(complete.key)!;
    const diskPath = stored.filePath!;
    fs.unlinkSync(diskPath);
    fs.mkdirSync(diskPath);

    try {
      const req = new NextRequest('http://localhost:3000/api/v1/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secretKey}`,
        },
        body: JSON.stringify({
          storageKey: complete.key,
          targetFormat: 'docx',
        }),
      });

      const res = await jobsRoute(req);
      expect(res.status).toBe(400);

      const rawBody = await res.text();
      const json = JSON.parse(rawBody);

      expect(json.detail).toBe('Stored object is unavailable.');
      expect(rawBody).not.toContain(diskPath);
      expect(rawBody).not.toContain(os.tmpdir());
      expect(rawBody).not.toMatch(/\/Volumes|\/Users|\/tmp\/|\/var\//);

      const errorMessages = logs.messages('error');
      expect(errorMessages.some((msg) => msg.includes('Target path is not a regular file:'))).toBe(true);
      expect(logs.serialized('error').join('\n')).not.toContain(diskPath);
    } finally {
      if (fs.existsSync(diskPath)) {
        fs.rmdirSync(diskPath);
      }
    }
  });

  it('does not leak disk path in multipart complete error when part file is missing on disk', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sessionToken = createSessionToken(testUser);

    // 1. Initiate multipart upload
    const initReq = new NextRequest('http://localhost:3000/api/storage/multipart?action=initiate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `easyconvert_session=${sessionToken}`,
      },
      body: JSON.stringify({ filename: 'assembly_leak.bin', totalSize: 'chunk-data'.length }),
    });
    const initRes = await multipartPost(initReq);
    expect(initRes.status).toBe(200);
    const { uploadId } = await initRes.json();

    // 2. Upload part 1
    const chunkReq = new NextRequest('http://localhost:3000/api/storage/multipart?action=chunk', {
      method: 'POST',
      headers: {
        Cookie: `easyconvert_session=${sessionToken}`,
        'x-upload-id': uploadId,
        'x-part-number': '1',
      },
      body: Buffer.from('chunk-data'),
    });
    const chunkRes = await multipartPost(chunkReq);
    expect(chunkRes.status).toBe(200);

    // 3. Delete part file from disk
    const part1Info = { filePath: path.join(globalSharedObjects.getStorageDir(), '.parts', uploadId, 'part-1.bin') };
    fs.unlinkSync(part1Info.filePath);

    // 4. Complete multipart upload
    const completeReq = new NextRequest('http://localhost:3000/api/storage/multipart?action=complete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `easyconvert_session=${sessionToken}`,
      },
      body: JSON.stringify({ uploadId }),
    });
    const completeRes = await multipartPost(completeReq);
    // The files of the session are gone, which the route answers as a session that no longer exists.
    expect(completeRes.status).toBe(404);

    const rawBody = await completeRes.text();
    expect(rawBody).not.toContain(part1Info.filePath);
    expect(rawBody).not.toContain(os.tmpdir());
    expect(rawBody).not.toMatch(/\/Volumes|\/Users|\/tmp\/|\/var\//);


    await s3Storage.abortMultipartUpload(uploadId);
  });
});
