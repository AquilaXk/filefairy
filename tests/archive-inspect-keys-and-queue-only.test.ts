import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST as inspectRoute } from '../src/app/api/v1/archives/inspect/route';
import * as conversions from '../src/lib/conversions';
import * as ownerAccess from '../src/lib/api-keys/owner-access';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { createSessionToken } from '../src/lib/auth/session';
import { userStore } from '../src/lib/auth/user-store';
import type { User } from '../src/lib/auth/types';
import { SINGLE_REQUEST_FILE_MAX_BYTES } from '../src/lib/plan-limits';
import { JobCancelledError, Worker, type Job } from '../src/lib/queue/bullmq-engine';
import {
  cancelJobAcrossQueues,
  conversionQueue,
  flushPendingCancellationListeners,
  processConversionJob,
  resourceQueues,
} from '../src/lib/queue/conversion-queue';
import { enqueueConversionJob } from '../src/lib/queue/enqueue';
import { graphScheduler } from '../src/lib/queue/graph';
import { sealGraph } from '../src/lib/queue/graph/node-jobs';
import { processQueuedArchiveInspection } from '../src/lib/queue/node-processor';
import { dispatchSyncArchiveInspection, rehydrateQueuedJobFailure } from '../src/lib/queue/wait-for-job';
import * as workerPresence from '../src/lib/queue/worker-presence';
import { PROBLEM_TYPE_BASE } from '../src/lib/refusal-codes';
import * as sandboxLauncher from '../src/lib/security/sandbox-launcher';
import { storageProvider } from '../src/lib/storage';
import { S3ObjectStorageService } from '../src/lib/storage/s3-storage';
import { globalSharedObjects } from '../src/lib/storage/shared-store';
import { FileRetentionLedger, setRetentionLedger } from '../src/lib/storage/retention-ledger';
import { deleteResult, registerResult } from '../src/lib/storage/retention-service';
import {
  ArchiveEncryptedHeaderError,
  ConversionFailedError,
  EngineMissingError,
  MissingVolumeError,
  QueueUnavailableError,
  type ConversionJobData,
  type ConversionJobResult,
} from '../src/lib/types';
import { restoreIsolatedRetentionLedger } from './helpers/isolated-retention-ledger';
import { oracleTest } from './helpers/oracle-test';
import { buildStoredRar4 } from './helpers/rar4-stored';
import { requireRealworldSample } from './helpers/realworld-sample';

const ROUTE_URL = 'http://localhost:3000/api/v1/archives/inspect';
const ONE_HOUR_MS = 3_600_000;
const NOT_FOUND_DETAIL = ownerAccess.STORAGE_OBJECT_NOT_FOUND;

async function buildZipBuffer(entries: Array<{ name: string; text: string }>): Promise<Buffer> {
  const zip = new JSZip();
  for (const entry of entries) {
    zip.file(entry.name, entry.text);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildEncryptedHeaderRar(): Buffer {
  const marker = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);
  const mainHead = Buffer.alloc(13);
  mainHead.writeUInt16LE(0x1234, 0);
  mainHead.writeUInt8(0x73, 2);
  mainHead.writeUInt16LE(0x0080, 3);
  mainHead.writeUInt16LE(13, 5);
  return Buffer.concat([marker, mainHead]);
}

async function makeUser(label: string): Promise<{ user: User; headers: Record<string, string> }> {
  const email = `${label}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}@inspect-p108.test`;
  const user = userStore.sanitizeUser(await userStore.createUser({ email, name: label, tier: 'paid', emailVerified: true }));
  return {
    user,
    headers: { Cookie: `easyconvert_session=${createSessionToken(user)}` },
  };
}

function postInspectJson(headers: Record<string, string>, payload: unknown): Promise<Response> {
  return inspectRoute(
    new NextRequest(ROUTE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    })
  );
}

describe('P1-08: POST /api/v1/archives/inspect key authorization, object release, and queue-only worker dispatch', () => {
  const createdKeys: string[] = [];
  const openWorkers: Worker<ConversionJobData, ConversionJobResult>[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.stubEnv('JOB_SECRET_SEAL_KEY', 'p108-archive-inspect-secret-seal-key-0001');
  });

  afterEach(async () => {
    while (openWorkers.length > 0) {
      await openWorkers.pop()!.close();
    }
    for (const key of createdKeys.splice(0)) {
      await Promise.resolve(storageProvider.deleteObject(key)).catch(() => undefined);
    }
    restoreIsolatedRetentionLedger();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    workerPresence.resetLocalLiveWorkersForTests();
  });

  async function saveStoredObject(key: string, buffer: Buffer, filename = 'archive.zip'): Promise<string> {
    await storageProvider.saveObject(key, buffer, 'application/zip', filename, ONE_HOUR_MS);
    createdKeys.push(key);
    return key;
  }

  describe('storage key authorization matching mayUseStorageKeyAsJobInput', () => {
    it('allows capability uploads/... keys for both uploader and another caller holding the key', async () => {
      const alice = await makeUser('cap_alice');
      const bob = await makeUser('cap_bob');
      const zipBytes = await buildZipBuffer([{ name: 'hello.txt', text: 'world' }]);
      const key = await saveStoredObject(`uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_cap.zip`, zipBytes, 'cap.zip');

      const aliceRes = await postInspectJson(alice.headers, { storageKey: key });
      expect(aliceRes.status).toBe(200);
      const aliceBody = await aliceRes.json();
      expect(aliceBody.format).toBe('zip');
      expect(aliceBody.entries.map((entry: { name: string }) => entry.name)).toEqual(['hello.txt']);

      const bobRes = await postInspectJson(bob.headers, { storageKey: key });
      expect(bobRes.status).toBe(200);
      const bobBody = await bobRes.json();
      expect(bobBody.format).toBe('zip');
      expect(bobBody.entries.map((entry: { name: string }) => entry.name)).toEqual(['hello.txt']);
    });

    it('allows owned intermediate/<graphId>/... keys and rejects foreign, cancelled, failed, foreign-owned, and other-namespace keys with 404', async () => {
      const alice = await makeUser('inter_alice');
      const bob = await makeUser('inter_bob');
      const zipBytes = await buildZipBuffer([{ name: 'node.txt', text: 'node' }]);

      const ownedGraphId = `graph_ok_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await graphScheduler.initGraph(
        ownedGraphId,
        sealGraph(ownedGraphId, {
          nodes: {
            upload: { op: 'import.upload', storageKey: 'uploads/src.zip' },
            conv: { op: 'convert', input: 'upload', targetFormat: 'zip' },
          },
        }),
        { ownerUserId: alice.user.id }
      );
      const ownedInterKey = await saveStoredObject(`intermediate/${ownedGraphId}/conv/out.zip`, zipBytes);

      const okRes = await postInspectJson(alice.headers, { storageKey: ownedInterKey });
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).entries.map((entry: { name: string }) => entry.name)).toEqual(['node.txt']);

      // Foreign caller on owned intermediate key -> 404
      const foreignInterRes = await postInspectJson(bob.headers, { storageKey: ownedInterKey });
      expect(foreignInterRes.status).toBe(404);
      expect((await foreignInterRes.json()).detail).toBe(NOT_FOUND_DETAIL);

      // Cancelled graph intermediate key -> 404 even for owner
      const cancelledGraphId = `graph_cancel_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await graphScheduler.initGraph(
        cancelledGraphId,
        sealGraph(cancelledGraphId, {
          nodes: {
            upload: { op: 'import.upload', storageKey: 'uploads/src.zip' },
            conv: { op: 'convert', input: 'upload', targetFormat: 'zip' },
          },
        }),
        { ownerUserId: alice.user.id }
      );
      const cancelledInterKey = await saveStoredObject(`intermediate/${cancelledGraphId}/conv/out.zip`, zipBytes);
      await graphScheduler.cancelGraph(cancelledGraphId, 'cancelled for test');

      const cancelledRes = await postInspectJson(alice.headers, { storageKey: cancelledInterKey });
      expect(cancelledRes.status).toBe(404);
      expect((await cancelledRes.json()).detail).toBe(NOT_FOUND_DETAIL);

      // Failed graph intermediate key -> 404 even for owner
      const failedGraphId = `graph_fail_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await graphScheduler.initGraph(
        failedGraphId,
        sealGraph(failedGraphId, {
          nodes: {
            upload: { op: 'import.upload', storageKey: 'uploads/src.zip' },
            conv: { op: 'convert', input: 'upload', targetFormat: 'zip' },
          },
        }),
        { ownerUserId: alice.user.id }
      );
      const failedInterKey = await saveStoredObject(`intermediate/${failedGraphId}/conv/out.zip`, zipBytes);
      await graphScheduler.onNodeFailed(failedGraphId, 'upload', 'boom');

      const failedRes = await postInspectJson(alice.headers, { storageKey: failedInterKey });
      expect(failedRes.status).toBe(404);
      expect((await failedRes.json()).detail).toBe(NOT_FOUND_DETAIL);

      // Foreign conversions/<other>/..., foreign uploads/<other>/..., and 'other' namespace -> 404
      const foreignConvKey = await saveStoredObject(`conversions/${alice.user.id}/secret.zip`, zipBytes);
      const foreignUserUploadKey = await saveStoredObject(`uploads/${alice.user.id}/staged.zip`, zipBytes);
      const otherNamespaceKey = await saveStoredObject('custom/outside.zip', zipBytes);
      const traversalKey = `uploads/../${foreignConvKey}`;

      for (const forbiddenKey of [foreignConvKey, foreignUserUploadKey, otherNamespaceKey, traversalKey]) {
        const res = await postInspectJson(bob.headers, { storageKey: forbiddenKey });
        expect(res.status, forbiddenKey).toBe(404);
        expect((await res.json()).detail, forbiddenKey).toBe(NOT_FOUND_DETAIL);
      }
    });

    it('returns 404 for a deleted retained result key', async () => {
      const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-inspect-retention-'));
      tempDirs.push(ledgerDir);
      setRetentionLedger(new FileRetentionLedger(ledgerDir));

      const alice = await makeUser('deleted_res');
      const zipBytes = await buildZipBuffer([{ name: 'gone.txt', text: 'bye' }]);
      const key = await saveStoredObject(`conversions/${alice.user.id}/${Date.now()}_retained.zip`, zipBytes);
      await registerResult(key);

      // Mark deleted past TTL so isResultDeleted returns true
      await deleteResult(storageProvider, key, Date.now() + 7 * 24 * 60 * 60 * 1000);

      const res = await postInspectJson(alice.headers, { storageKey: key });
      expect(res.status).toBe(404);
      expect((await res.json()).detail).toBe(NOT_FOUND_DETAIL);
    });
  });

  describe('deterministic stored.release() cleanup in hybrid mode', () => {
    it('calls stored.release() on both 200 success and 422 inspection failure', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'hybrid');
      const alice = await makeUser('release_check');

      // 1. 200 success
      const okBytes = await buildZipBuffer([{ name: 'ok.txt', text: 'content' }]);
      const okKey = await saveStoredObject(`uploads/${Date.now()}_release_ok.zip`, okBytes, 'ok.zip');
      const okRelease = vi.fn(async () => undefined);
      const origGetObject = storageProvider.getObject.bind(storageProvider);
      const getObjectSpy = vi.spyOn(storageProvider, 'getObject').mockImplementation(async (k: string) => {
        const obj = await origGetObject(k);
        if (!obj) return undefined;
        return {
          ...obj,
          buffer: obj.buffer,
          release: k === okKey ? okRelease : async () => undefined,
        };
      });

      const okRes = await postInspectJson(alice.headers, { storageKey: okKey });
      expect(okRes.status).toBe(200);
      expect(okRelease).toHaveBeenCalledTimes(1);

      // 2. 422 failure (encrypted header RAR)
      const encBytes = buildEncryptedHeaderRar();
      const failKey = await saveStoredObject(`uploads/${Date.now()}_release_fail.rar`, encBytes, 'locked.rar');
      const failRelease = vi.fn(async () => undefined);
      getObjectSpy.mockImplementation(async (k: string) => {
        const obj = await origGetObject(k);
        if (!obj) return undefined;
        return {
          ...obj,
          buffer: obj.buffer,
          release: k === failKey ? failRelease : async () => undefined,
        };
      });

      const failRes = await postInspectJson(alice.headers, { storageKey: failKey });
      expect(failRes.status).toBe(422);
      expect(failRelease).toHaveBeenCalledTimes(1);
    });
  });

  describe('WEB_EXECUTION_MODE=queue-only behavior', () => {
    it('fails closed with 503 when no live worker exists without calling local inspectArchive', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(false);
      const inspectSpy = vi.spyOn(conversions, 'inspectArchive');
      const alice = await makeUser('qo_no_worker');

      const zipBytes = await buildZipBuffer([{ name: 'item.txt', text: 'data' }]);
      const key = await saveStoredObject(`uploads/${Date.now()}_no_worker.zip`, zipBytes, 'no_worker.zip');

      const res = await postInspectJson(alice.headers, { storageKey: key });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.type).toBe(`${PROBLEM_TYPE_BASE}service-unavailable`);
      expect(inspectSpy).not.toHaveBeenCalled();

      // Also verify direct helper throws QueueUnavailableError
      await expect(
        dispatchSyncArchiveInspection({
          archiveBuffer: zipBytes,
          inputBytes: zipBytes.length,
          filename: 'no_worker.zip',
          userId: alice.user.id,
          tier: 'paid',
        })
      ).rejects.toBeInstanceOf(QueueUnavailableError);
      expect(inspectSpy).not.toHaveBeenCalled();
    });

    it('dispatches { storageKey } to worker without calling web getObject, preserves storageKey, seals password, and skips job history', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const alice = await makeUser('qo_storage_key');

      const zipBytes = await buildZipBuffer([{ name: 'packed.txt', text: 'inside zip' }]);
      const key = await saveStoredObject(`uploads/${Date.now()}_qo.zip`, zipBytes, 'qo.zip');

      let capturedJobData: ConversionJobData | undefined;
      const origAdd = resourceQueues.cpu.add.bind(resourceQueues.cpu);
      vi.spyOn(resourceQueues.cpu, 'add').mockImplementation(async (name, data, opts) => {
        capturedJobData = data;
        return origAdd(name, data, opts);
      });

      const recordFileSpy = vi.spyOn(redisKeyStore, 'recordUserFile');
      // On local S3Storage, stat() reads objects map via this.getObject(), so stub stat() cleanly to isolate direct getObject() calls.
      const statSpy = vi.spyOn(storageProvider, 'stat').mockResolvedValue({
        size: zipBytes.length,
        etag: '"qo"',
        mimeType: 'application/zip',
        filename: 'qo.zip',
      });
      const getObjectSpy = vi.spyOn(storageProvider, 'getObject');

      // Run a real worker backed by processConversionJob -> processNodeJob -> processQueuedArchiveInspection
      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        processConversionJob,
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const res = await postInspectJson(alice.headers, {
        storageKey: key,
        filename: 'custom-name.zip',
        password: 'top-secret-password',
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.format).toBe('zip');
      expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(['packed.txt']);

      // Web checked stat once and did not call getObject: only the worker called getObject once
      expect(statSpy).toHaveBeenCalledTimes(1);
      expect(getObjectSpy).toHaveBeenCalledTimes(1);
      expect(getObjectSpy).toHaveBeenCalledWith(key);
      statSpy.mockRestore();

      // Password was sealed before writing to queue, never plaintext
      expect(capturedJobData?.archiveInspect?.storageKey).toBe(key);
      expect(capturedJobData?.archiveInspect?.filename).toBe('custom-name.zip');
      expect(capturedJobData?.transientSyncWait).toBe(true);
      const queuedOptions = capturedJobData?.archiveInspect?.options as Record<string, unknown> | undefined;
      expect(queuedOptions?.password).toBeUndefined();
      expect(typeof queuedOptions?.sealedPassword).toBe('string');
      expect(JSON.stringify(capturedJobData)).not.toContain('top-secret-password');

      // Caller's storageKey was preserved in storage
      expect(await storageProvider.stat(key)).not.toBeNull();

      // Archive inspections never appear in user conversion history
      expect(recordFileSpy).not.toHaveBeenCalled();
    });

    it('stages multipart/raw bytes in queue-only mode, cleans up staged tempInputKey, and passes sealed password to worker', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const alice = await makeUser('qo_multipart');
      const zipBytes = await buildZipBuffer([{ name: 'upload-entry.txt', text: 'hello' }]);

      let stagedKeySeen: string | undefined;
      let workerSawPassword: string | undefined;
      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        async (job: Job<ConversionJobData, ConversionJobResult>) => {
          stagedKeySeen = job.data.archiveInspect?.storageKey;
          expect(stagedKeySeen).toMatch(/^uploads\//);
          const stored = await storageProvider.getObject(stagedKeySeen!);
          expect(stored?.buffer.equals(zipBytes)).toBe(true);
          const { openPasswordOption } = await import('../src/lib/queue/option-secrets');
          const opened = openPasswordOption(job.data.archiveInspect?.options ?? {}, job.id);
          workerSawPassword = opened.password;
          return processQueuedArchiveInspection(job, storageProvider);
        },
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const form = new FormData();
      form.append('file', new File([new Uint8Array(zipBytes)], 'uploaded.zip', { type: 'application/zip' }));
      form.append('password', 'multipart-secret');

      const res = await inspectRoute(
        new NextRequest(ROUTE_URL, {
          method: 'POST',
          headers: alice.headers,
          body: form,
        })
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual(['upload-entry.txt']);
      expect(workerSawPassword).toBe('multipart-secret');

      // Staged temporary input key must be cleaned up by settleQueueOnlyCleanup
      expect(stagedKeySeen).toBeTruthy();
      expect(await storageProvider.stat(stagedKeySeen!)).toBeNull();
    });

    it('preserves 422 for ArchiveEncryptedHeaderError, MissingVolumeError, and ConversionFailedError, and 503 for EngineMissingError', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const alice = await makeUser('qo_errors');
      const zipBytes = await buildZipBuffer([{ name: 'dummy.txt', text: 'x' }]);
      const key = await saveStoredObject(`uploads/${Date.now()}_err.zip`, zipBytes, 'err.zip');

      const scenarios = [
        {
          name: 'ArchiveEncryptedHeaderError',
          create: () => new ArchiveEncryptedHeaderError('Header encrypted; supply password'),
          expectedStatus: 422,
          expectedType: `${PROBLEM_TYPE_BASE}archive-encrypted-header`,
          expectedTitle: 'Archive Header Encrypted',
        },
        {
          name: 'MissingVolumeError',
          create: () => new MissingVolumeError('bundle.part2.rar'),
          expectedStatus: 422,
          expectedType: `${PROBLEM_TYPE_BASE}missing-archive-volume`,
          expectedTitle: 'Missing Archive Volume',
        },
        {
          name: 'ConversionFailedError',
          create: () => new ConversionFailedError('Unsupported or unrecognized archive format for inspection.'),
          expectedStatus: 422,
          expectedType: `${PROBLEM_TYPE_BASE}invalid-archive`,
          expectedTitle: 'Invalid Archive',
        },
        {
          name: 'EngineMissingError',
          create: () => new EngineMissingError('7z binary not installed at /usr/bin/7z'),
          expectedStatus: 503,
          expectedType: `${PROBLEM_TYPE_BASE}engine-unavailable`,
          expectedTitle: 'Engine Unavailable',
        },
      ];

      for (const scenario of scenarios) {
        const worker = new Worker<ConversionJobData, ConversionJobResult>(
          [resourceQueues.cpu],
          async () => {
            throw scenario.create();
          },
          { concurrency: 1 }
        );
        openWorkers.push(worker);

        const res = await postInspectJson(alice.headers, { storageKey: key });
        await openWorkers.pop()!.close();

        expect(res.status, scenario.name).toBe(scenario.expectedStatus);
        const body = await res.json();
        expect(body.type, scenario.name).toBe(scenario.expectedType);
        expect(body.title, scenario.name).toBe(scenario.expectedTitle);
        if (scenario.expectedStatus === 503) {
          expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
          expect(body.detail).not.toContain('/usr/bin/7z');
        }
      }

      // Server fault (>= 500) must answer 500 without leaking worker internal paths or collapsing to 422
      const crashWorker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        async () => {
          throw new Error('crash reading /tmp/worker-scratch/secret.zip');
        },
        { concurrency: 1 }
      );
      openWorkers.push(crashWorker);
      const crashRes = await postInspectJson(alice.headers, { storageKey: key });
      await openWorkers.pop()!.close();
      expect(crashRes.status).toBe(500);
      const crashBody = await crashRes.json();
      expect(crashBody.detail).toBe('Failed to inspect archive.');
      expect(JSON.stringify(crashBody)).not.toContain('/tmp/worker-scratch');

      // ConversionFailedError carrying numeric status >= 500 must also answer 500 rather than 422
      const faultWorker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        async () => {
          const fault = new ConversionFailedError('worker state corruption');
          (fault as { status?: number }).status = 500;
          throw fault;
        },
        { concurrency: 1 }
      );
      openWorkers.push(faultWorker);
      const faultRes = await postInspectJson(alice.headers, { storageKey: key });
      await openWorkers.pop()!.close();
      expect(faultRes.status).toBe(500);
      expect((await faultRes.json()).detail).toBe('Failed to inspect archive.');

      // Caller-supplied { storageKey } must remain intact after worker errors
      expect(await storageProvider.stat(key)).not.toBeNull();
    }, 20_000);

    it('masks missing worker input objects to 500 without leaking keys and cleans up cleanupUploadKeys only on final failure', async () => {
      const alice = await makeUser('missing_input_500');
      const zipBytes = await buildZipBuffer([{ name: 'temp.txt', text: 'tmp' }]);
      const retryKeptKey = await saveStoredObject(
        `uploads/${alice.user.id}/missing_retry_keep_${Date.now()}.zip`,
        zipBytes,
        'tmp.zip'
      );
      const missingKey = `uploads/${alice.user.id}/nonexistent_${Date.now()}.zip`;

      // Non-final retryable attempt must throw plain Error (not ConversionFailedError) and retain staged upload for retry
      const retryJob = {
        id: 'job_missing_retry_1',
        attemptsMade: 1,
        opts: { attempts: 3 },
        data: {
          jobId: 'job_missing_retry_1',
          originalFilename: 'tmp.zip',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: zipBytes.length,
          options: {},
          userId: alice.user.id,
          archiveInspect: { storageKey: missingKey, cleanupUploadKeys: [retryKeptKey] },
        },
      } as Job<ConversionJobData, ConversionJobResult>;
      const retryErr = await processQueuedArchiveInspection(retryJob, storageProvider).catch((e: unknown) => e);
      expect(retryErr).toBeInstanceOf(Error);
      expect(retryErr).not.toBeInstanceOf(ConversionFailedError);
      expect(await storageProvider.stat(retryKeptKey)).not.toBeNull();

      // Rehydrating that untyped Error must mask the staged key and yield status 500
      const rehydrated = rehydrateQueuedJobFailure({ message: (retryErr as Error).message });
      expect((rehydrated as { status?: number }).status).toBe(500);
      expect(rehydrated.message).toBe('Internal conversion error');
      expect(rehydrated.message).not.toContain(missingKey);

      // Final failure attempt must delete staged cleanupUploadKeys
      const finalJob = { ...retryJob, attemptsMade: 3 } as Job<ConversionJobData, ConversionJobResult>;
      await expect(processQueuedArchiveInspection(finalJob, storageProvider)).rejects.toThrow(
        `Input storage object missing for key "${missingKey}".`
      );
      expect(await storageProvider.stat(retryKeptKey)).toBeNull();

      // End-to-end HTTP POST /api/v1/archives/inspect in queue-only mode returns 500 without leaking storageKey
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const key = `uploads/${Date.now()}_disappeared.zip`;
      const statSpy = vi.spyOn(storageProvider, 'stat').mockResolvedValue({
        size: zipBytes.length,
        etag: '"gone"',
        mimeType: 'application/zip',
        filename: 'disappeared.zip',
      });
      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        processConversionJob,
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const res = await postInspectJson(alice.headers, { storageKey: key });
      statSpy.mockRestore();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.detail).toBe('Failed to inspect archive.');
      expect(JSON.stringify(body)).not.toContain(key);
    }, 20_000);

    it('enforces inspectSizeProblem parity (400 empty and 413 oversized) on raw binary payloads', async () => {
      const alice = await makeUser('raw_size_parity');
      const inspectSpy = vi.spyOn(conversions, 'inspectArchive');

      // 0-byte raw body keeps 400 Empty archive payload response
      const emptyRes = await inspectRoute(
        new NextRequest(ROUTE_URL, {
          method: 'POST',
          headers: { ...alice.headers, 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(0),
        })
      );
      expect(emptyRes.status).toBe(400);
      expect((await emptyRes.json()).detail).toBe('Empty archive payload provided for inspection.');

      // > SINGLE_REQUEST_FILE_MAX_BYTES raw body returns 413 before inspecting buffer
      const oversizedReq = new NextRequest(ROUTE_URL, {
        method: 'POST',
        headers: { ...alice.headers, 'Content-Type': 'application/octet-stream' },
      });
      Object.defineProperty(oversizedReq, 'arrayBuffer', {
        value: vi.fn(async () => ({ byteLength: SINGLE_REQUEST_FILE_MAX_BYTES + 1 }) as ArrayBuffer),
      });
      const oversizedRes = await inspectRoute(oversizedReq);
      expect(oversizedRes.status).toBe(413);
      const oversizedBody = await oversizedRes.json();
      expect(oversizedBody.detail).toContain('uploaded archive');
      expect(oversizedBody.detail).toContain('POST /api/v1/jobs');
      expect(inspectSpy).not.toHaveBeenCalled();
    });

    it('cleans up staged tempInputKey via worker and cancellation listener when client aborts past CANCEL_SETTLE_MAX_MS', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const alice = await makeUser('qo_late_abort');
      const zipBytes = await buildZipBuffer([{ name: 'slow.txt', text: 'payload' }]);

      let stagedKeySeen: string | undefined;
      let activeJob: Job<ConversionJobData, ConversionJobResult> | undefined;
      let releaseWorker!: () => void;
      const workerStarted = new Promise<void>((resolve) => {
        const releaseGate = new Promise<void>((done) => {
          releaseWorker = done;
        });
        const worker = new Worker<ConversionJobData, ConversionJobResult>(
          [resourceQueues.cpu],
          async (job: Job<ConversionJobData, ConversionJobResult>) => {
            activeJob = job;
            stagedKeySeen = job.data.archiveInspect?.storageKey;
            expect(job.data.archiveInspect?.cleanupUploadKeys).toEqual([stagedKeySeen]);
            resolve();
            await releaseGate;
            return processQueuedArchiveInspection(job, storageProvider);
          },
          { concurrency: 1 }
        );
        openWorkers.push(worker);
      });

      const ac = new AbortController();
      const dispatchPromise = dispatchSyncArchiveInspection({
        archiveBuffer: zipBytes,
        inputBytes: zipBytes.length,
        filename: 'slow.zip',
        userId: alice.user.id,
        tier: 'paid',
        signal: ac.signal,
      });

      await workerStarted;

      // Simulate distributed worker remaining 'active' past CANCEL_SETTLE_MAX_MS while abort signal reaches active attempt
      const cancelSpy = vi.spyOn(resourceQueues.cpu, 'cancelJob').mockImplementation(async (_id, reason) => {
        activeJob?._abortAttempt(new JobCancelledError(reason || 'cancelled'));
        return true;
      });
      const getJobSpy = vi.spyOn(resourceQueues.cpu, 'getJob').mockImplementation(async (id) => {
        if (!activeJob || activeJob.id !== id) return undefined;
        return Object.assign(Object.create(Object.getPrototypeOf(activeJob)), activeJob, {
          getState: async () => 'active' as const,
        });
      });

      ac.abort(new Error('client timed out'));

      // settleQueueOnlyCleanup exits after CANCEL_SETTLE_MAX_MS with settledNotActive === false, preserving tempInputKey for worker
      await expect(dispatchPromise).rejects.toThrow();
      cancelSpy.mockRestore();
      getJobSpy.mockRestore();
      expect(stagedKeySeen).toBeTruthy();
      expect(await storageProvider.stat(stagedKeySeen!)).not.toBeNull();

      // Once worker exits via processQueuedArchiveInspection abort handler, tempInputKey is deleted
      releaseWorker();
      await openWorkers.pop()!.close();
      await flushPendingCancellationListeners();
      expect(await storageProvider.stat(stagedKeySeen!)).toBeNull();

      // Also verify attachJobCancellationListeners cleans up cleanupUploadKeys when an unstarted job is cancelled in queue
      const queuedKey = await saveStoredObject(
        `uploads/${alice.user.id}/queued_cancel_${Date.now()}.zip`,
        zipBytes,
        'queued_cancel.zip'
      );
      const queuedJobId = `syncinspect_cancel_test_${Date.now()}`;
      await enqueueConversionJob(
        resourceQueues.cpu,
        'archive-inspect-sync',
        {
          jobId: queuedJobId,
          originalFilename: 'queued_cancel.zip',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: zipBytes.length,
          options: {},
          userId: alice.user.id,
          resourceClass: 'cpu',
          transientSyncWait: true,
          archiveInspect: {
            storageKey: queuedKey,
            filename: 'queued_cancel.zip',
            cleanupUploadKeys: [queuedKey],
          },
        },
        { jobId: queuedJobId },
        { tier: 'paid', inputBytes: zipBytes.length }
      );
      expect(await cancelJobAcrossQueues(queuedJobId, 'client disconnected')).toBe(true);
      await flushPendingCancellationListeners();
      expect(await storageProvider.stat(queuedKey)).toBeNull();
    }, 20_000);

    it('never deletes caller-supplied { storageKey } uploads on worker completion, failure, or cancellation', async () => {
      const alice = await makeUser('caller_key_preserve');
      const zipBytes = await buildZipBuffer([{ name: 'keep.txt', text: 'forever' }]);
      const callerKey = await saveStoredObject(
        `uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_keep.zip`,
        zipBytes,
        'keep.zip'
      );

      // 1. Worker completion preserves callerKey
      const okJob = {
        id: 'job_caller_ok',
        attemptsMade: 1,
        opts: { attempts: 1 },
        data: {
          jobId: 'job_caller_ok',
          originalFilename: 'keep.zip',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: zipBytes.length,
          options: {},
          userId: alice.user.id,
          archiveInspect: { storageKey: callerKey, filename: 'keep.zip' },
        },
      } as Job<ConversionJobData, ConversionJobResult>;
      const okRes = await processQueuedArchiveInspection(okJob, storageProvider);
      expect(okRes.archiveInspection).toMatchObject({ format: 'zip', totalEntries: 1 });
      expect(await storageProvider.stat(callerKey)).not.toBeNull();

      // 2. Worker final failure preserves callerKey
      const encKey = await saveStoredObject(
        `uploads/${Date.now()}_${crypto.randomBytes(4).toString('hex')}_keep_enc.rar`,
        buildEncryptedHeaderRar(),
        'keep_enc.rar'
      );
      const failJob = {
        id: 'job_caller_fail',
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: {
          jobId: 'job_caller_fail',
          originalFilename: 'keep_enc.rar',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: 20,
          options: {},
          userId: alice.user.id,
          archiveInspect: { storageKey: encKey, filename: 'keep_enc.rar' },
        },
      } as Job<ConversionJobData, ConversionJobResult>;
      await expect(processQueuedArchiveInspection(failJob, storageProvider)).rejects.toThrow(
        ArchiveEncryptedHeaderError
      );
      expect(await storageProvider.stat(encKey)).not.toBeNull();

      // 3. Queue cancellation preserves callerKey
      const cancelJobId = `syncinspect_caller_cancel_${Date.now()}`;
      await enqueueConversionJob(
        resourceQueues.cpu,
        'archive-inspect-sync',
        {
          jobId: cancelJobId,
          originalFilename: 'keep.zip',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: zipBytes.length,
          options: {},
          userId: alice.user.id,
          resourceClass: 'cpu',
          transientSyncWait: true,
          archiveInspect: { storageKey: callerKey, filename: 'keep.zip' },
        },
        { jobId: cancelJobId },
        { tier: 'paid', inputBytes: zipBytes.length }
      );
      expect(await cancelJobAcrossQueues(cancelJobId, 'caller aborted')).toBe(true);
      await flushPendingCancellationListeners();
      expect(await storageProvider.stat(callerKey)).not.toBeNull();
    });

    it('rejects oversized multipart uploads lazily before buffering fileEntry.arrayBuffer()', async () => {
      const alice = await makeUser('lazy_multipart_413');
      const arrayBufferSpy = vi.fn(async () => new ArrayBuffer(0));
      const oversizedFile = new File([new Uint8Array(1)], 'huge.zip', { type: 'application/zip' });
      Object.defineProperty(oversizedFile, 'size', { value: SINGLE_REQUEST_FILE_MAX_BYTES + 1 });
      oversizedFile.arrayBuffer = arrayBufferSpy;

      const fakeForm = new FormData();
      vi.spyOn(fakeForm, 'get').mockImplementation((name: string) => (name === 'file' ? oversizedFile : null));

      const req = new NextRequest(ROUTE_URL, {
        method: 'POST',
        headers: {
          ...alice.headers,
          'Content-Type': 'multipart/form-data; boundary=lazy-test',
        },
      });
      Object.defineProperty(req, 'formData', { value: vi.fn(async () => fakeForm) });

      const res = await inspectRoute(req);
      expect(res.status).toBe(413);
      expect(arrayBufferSpy).not.toHaveBeenCalled();
    });

    it('never runs local inspectArchive or web getObject when dispatching { storageKey } to a remote worker', async () => {
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      vi.spyOn(workerPresence, 'hasLiveQueueWorker').mockResolvedValue(true);
      const alice = await makeUser('qo_web_isolation');
      const zipBytes = await buildZipBuffer([{ name: 'remote.txt', text: 'ok' }]);
      const key = await saveStoredObject(`uploads/${Date.now()}_isolation.zip`, zipBytes, 'isolation.zip');

      const statSpy = vi.spyOn(storageProvider, 'stat').mockResolvedValue({
        size: zipBytes.length,
        etag: '"iso"',
        mimeType: 'application/zip',
        filename: 'isolation.zip',
      });
      const getObjectSpy = vi.spyOn(storageProvider, 'getObject');
      const inspectSpy = vi.spyOn(conversions, 'inspectArchive');

      const worker = new Worker<ConversionJobData, ConversionJobResult>(
        [resourceQueues.cpu],
        async (job) => ({
          jobId: job.id,
          status: 'completed',
          resultKey: '',
          downloadUrl: '',
          filename: 'isolation.zip',
          mimeType: 'application/json',
          size: zipBytes.length,
          durationMs: 1,
          archiveInspection: {
            format: 'zip',
            totalEntries: 1,
            totalUncompressedBytes: 2,
            totalCompressedBytes: 2,
            isEncrypted: false,
            entries: [{ name: 'remote.txt', uncompressedSize: 2, isEncrypted: false, isDirectory: false }],
            extractable: true,
            unextractableReasons: [],
          },
        }),
        { concurrency: 1 }
      );
      openWorkers.push(worker);

      const res = await postInspectJson(alice.headers, { storageKey: key });
      expect(res.status).toBe(200);
      expect(statSpy).toHaveBeenCalledTimes(1);
      expect(getObjectSpy).not.toHaveBeenCalled();
      expect(inspectSpy).not.toHaveBeenCalled();
    });

    it('processQueuedArchiveInspection releases scoped stored object even when inspectArchive fails', async () => {
      const alice = await makeUser('worker_release');
      const encBytes = buildEncryptedHeaderRar();
      const key = await saveStoredObject(`uploads/${Date.now()}_worker_rel.rar`, encBytes, 'locked.rar');

      const releaseSpy = vi.fn(async () => undefined);
      const origGetObject = storageProvider.getObject.bind(storageProvider);
      const customStorage = {
        ...storageProvider,
        getObject: vi.fn(async (k: string) => {
          const obj = await origGetObject(k);
          if (!obj) return undefined;
          return { ...obj, buffer: obj.buffer, release: releaseSpy };
        }),
      };

      const fakeJob = {
        id: 'job_worker_rel_1',
        data: {
          jobId: 'job_worker_rel_1',
          originalFilename: 'locked.rar',
          sourceFormat: 'zip',
          targetFormat: 'zip',
          fileSize: encBytes.length,
          options: {},
          userId: alice.user.id,
          archiveInspect: { storageKey: key, filename: 'locked.rar' },
        },
      } as Job<ConversionJobData, ConversionJobResult>;

      await expect(processQueuedArchiveInspection(fakeJob, customStorage as never)).rejects.toThrow(
        ArchiveEncryptedHeaderError
      );
      expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it('materializes buffer before cleanupUploadKeys deletes a cross-process fileBackedObject', async () => {
      const alice = await makeUser('cross_proc_file_backed');
      const zipBytes = await buildZipBuffer([{ name: 'two_proc.txt', text: 'shared-disk-bytes' }]);
      const stagedKey = await saveStoredObject(
        `uploads/${alice.user.id}/cross_proc_${Date.now()}.zip`,
        zipBytes,
        'two_proc.zip'
      );
      // Drop in-process caches while keeping .meta.json and .bin on disk so a separate backend reconstructs fileBackedObject.
      globalSharedObjects.evictInMemory(stagedKey);
      const workerStorage = new S3ObjectStorageService();
      try {
        const job = {
          id: 'job_cross_proc_file_backed',
          attemptsMade: 1,
          opts: { attempts: 1 },
          data: {
            jobId: 'job_cross_proc_file_backed',
            originalFilename: 'two_proc.zip',
            sourceFormat: 'zip',
            targetFormat: 'zip',
            fileSize: zipBytes.length,
            options: {},
            userId: alice.user.id,
            archiveInspect: {
              storageKey: stagedKey,
              filename: 'two_proc.zip',
              cleanupUploadKeys: [stagedKey],
            },
          },
        } as Job<ConversionJobData, ConversionJobResult>;

        const result = await processQueuedArchiveInspection(job, workerStorage);
        expect(result.size).toBe(zipBytes.length);
        expect(result.filename).toBe('two_proc.zip');
        expect(result.archiveInspection).toMatchObject({
          format: 'zip',
          totalEntries: 1,
          entries: [expect.objectContaining({ name: 'two_proc.txt' })],
        });
        expect(workerStorage.stat(stagedKey)).toBeNull();
      } finally {
        workerStorage.stopGc();
      }
    });

    it('classifies multi-volume RAR first parts as 422 #missing-archive-volume via 7z CLI, queue-only worker, and pure-TS fallback', async () => {
      const alice = await makeUser('rar_missing_vol');
      const entries = [
        { name: 'a.txt', data: Buffer.from('first file') },
        { name: 'vols/big.txt', data: Buffer.alloc(4000, 0x41) },
      ];
      const rarOldFirst = buildStoredRar4(entries, { firstVolume: true });
      const rarNewFirst = buildStoredRar4(entries, { firstVolume: true, newNumbering: true });

      const postMultipart = (buf: Buffer, filename: string) => {
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(buf)], { type: 'application/vnd.rar' }), filename);
        return inspectRoute(
          new NextRequest(ROUTE_URL, {
            method: 'POST',
            headers: alice.headers,
            body: form,
          })
        );
      };

      // 1. Direct inspection (uses 7z CLI when installed) for old numbering (.r00) and new numbering (.part2.rar).
      const oldRes = await postMultipart(rarOldFirst, 'rarfile-rar3-old.rar');
      expect(oldRes.status).toBe(422);
      const oldProblem = (await oldRes.json()) as { type: string; title: string; detail: string };
      expect(oldProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(oldProblem.title).toBe('Missing Archive Volume');
      expect(oldProblem.detail).toContain('rarfile-rar3-old.r00');

      const newRes = await postMultipart(rarNewFirst, 'bundle.part1.rar');
      expect(newRes.status).toBe(422);
      const newProblem = (await newRes.json()) as { type: string; title: string; detail: string };
      expect(newProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(newProblem.detail).toContain('bundle.part2.rar');

      // Renamed new-numbering multi-volume RAR must not leak internal scratch filenames (`archive.r00` / `archive.part2.rar`).
      const renamedRes = await postMultipart(rarNewFirst, 'upload.bin');
      expect(renamedRes.status).toBe(422);
      const renamedProblem = (await renamedRes.json()) as { type: string; detail: string };
      expect(renamedProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(renamedProblem.detail).toBe(
        'Could not read the archive: it is the first part of a multi-volume set and the other parts are not part of the upload; upload all parts together as one archive.'
      );

      // Multi-volume RAR4 whose entries fit completely inside volume 1 (MHD_VOLUME + EARC_NEXT_VOLUME, no LHD_SPLIT_AFTER).
      const unsplitVol = Buffer.from(buildStoredRar4([{ name: 'whole.txt', data: Buffer.from('complete in vol 1') }]));
      unsplitVol.writeUInt16LE(0x0001, 10);
      unsplitVol.writeUInt16LE(zlib.crc32(unsplitVol.subarray(9, 20)) & 0xffff, 7);
      const endOff = unsplitVol.length - 7;
      unsplitVol.writeUInt16LE(0x0001, endOff + 3);
      unsplitVol.writeUInt16LE(zlib.crc32(unsplitVol.subarray(endOff + 2, endOff + 7)) & 0xffff, endOff);

      const unsplitRes = await postMultipart(unsplitVol, 'unsplit.rar');
      expect(unsplitRes.status).toBe(422);
      const unsplitProblem = (await unsplitRes.json()) as { type: string; detail: string };
      expect(unsplitProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(unsplitProblem.detail).toContain('unsplit.r00');

      // 2. Pure-TS RAR4 fallback when 7z is unavailable also throws MissingVolumeError -> 422 #missing-archive-volume.
      vi.stubEnv('P7ZIP_PATH', '/nonexistent/7z-missing');
      const fallbackRes = await postMultipart(rarOldFirst, 'rarfile-rar3-old.rar');
      expect(fallbackRes.status).toBe(422);
      const fallbackProblem = (await fallbackRes.json()) as { type: string; detail: string };
      expect(fallbackProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(fallbackProblem.detail).toContain('rarfile-rar3-old.r00');

      const unsplitFallbackRes = await postMultipart(unsplitVol, 'unsplit.rar');
      expect(unsplitFallbackRes.status).toBe(422);
      const unsplitFallbackProblem = (await unsplitFallbackRes.json()) as { type: string; detail: string };
      expect(unsplitFallbackProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(unsplitFallbackProblem.detail).toContain('unsplit.r00');
      vi.unstubAllEnvs();
      vi.stubEnv('JOB_SECRET_SEAL_KEY', 'p108-archive-inspect-secret-seal-key-0001');

      // 3. Queue-only worker dispatch preserves MissingVolumeError across Redis telemetry -> 422 #missing-archive-volume.
      vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
      openWorkers.push(
        new Worker<ConversionJobData, ConversionJobResult>(
          [conversionQueue, ...Object.values(resourceQueues)],
          processConversionJob,
          { concurrency: 2 }
        )
      );
      await workerPresence.registerLiveWorkerHeartbeat('test-rar-inspect-worker');

      const queuedRes = await postMultipart(rarOldFirst, 'rarfile-rar3-old.rar');
      expect(queuedRes.status).toBe(422);
      const queuedProblem = (await queuedRes.json()) as { type: string; title: string; detail: string };
      expect(queuedProblem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
      expect(queuedProblem.title).toBe('Missing Archive Volume');
      expect(queuedProblem.detail).toContain('rarfile-rar3-old.r00');
    });

    it('classifies RAR5 multi-volume headers and 7z Missing volume errors while rejecting non-volume or truncated RAR5 headers', async () => {
      const RAR5_SIG = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
      const buildRar5Header = (bodyBytes: number[]): Buffer =>
        Buffer.concat([RAR5_SIG, Buffer.from([0, 0, 0, 0]), Buffer.from(bodyBytes)]);

      const cleanListing = 'Path = entry.txt\nSize = 12\nPacked Size = 12\nSplit Before = -\nSplit After = -\n';
      const spy = vi.spyOn(sandboxLauncher, 'launchSandboxedBinary');
      try {
        // 1. RAR5 first volume with multi-byte vint headerSize, HFL_EXTRA (0x01), HFL_DATA (0x02), and AFL_VOLUME (0x01).
        const rar5First = buildRar5Header([0x80, 0x01, 0x01, 0x03, 0x04, 0x00, 0x01, 0x00]);
        spy.mockRejectedValueOnce(Object.assign(new Error('7z exit 2'), { stdout: cleanListing, stderr: '' }));
        await expect(conversions.inspectArchive(rar5First, { filename: 'photos.part1.rar' })).rejects.toSatisfy(
          (err: unknown) => err instanceof MissingVolumeError && err.message.includes('photos.part2.rar')
        );

        // 2. RAR5 later volume (AFL_VOLUME | AFL_VOLNUMBER = 0x03) reports later-part refusal.
        const rar5Later = buildRar5Header([0x10, 0x01, 0x00, 0x03, 0x01, 0x00]);
        spy.mockRejectedValueOnce(Object.assign(new Error('7z exit 2'), { stdout: cleanListing, stderr: '' }));
        await expect(conversions.inspectArchive(rar5Later, { filename: 'photos.part2.rar' })).rejects.toSatisfy(
          (err: unknown) => err instanceof MissingVolumeError && err.message.includes('later part')
        );

        // 3. Explicit 7z `ERROR = Missing volume : archive.r00` stderr line derives next volume from caller filename without leaking `archive.r00`.
        const rar4Single = buildStoredRar4([{ name: 'solo.txt', data: Buffer.from('solo') }]);
        spy.mockRejectedValueOnce(
          Object.assign(new Error('7z exit 2'), { stdout: '', stderr: 'ERROR = Missing volume : archive.r00\n' })
        );
        await expect(conversions.inspectArchive(rar4Single, { filename: 'archive-real.rar' })).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof MissingVolumeError &&
            err.message.includes('archive-real.r00') &&
            !err.message.includes('archive.r00')
        );

        // 4. Non-volume RAR5, non-main header type, short RAR5, and truncated vint payloads fall through to ConversionFailedError.
        const invalidCases = [
          buildRar5Header([0x10, 0x01, 0x00, 0x00]), // archiveFlags without AFL_VOLUME
          buildRar5Header([0x10, 0x02, 0x00, 0x01]), // headerType !== MAIN (1)
          buildRar5Header([0x80, 0x80, 0x80, 0x80]), // unterminated headerSize vint
          buildRar5Header([0x10, 0x01, 0x80, 0x80]), // unterminated headerFlags vint
          buildRar5Header([0x10, 0x01, 0x01, 0x80]), // unterminated HFL_EXTRA vint
          buildRar5Header([0x10, 0x01, 0x02, 0x80]), // unterminated HFL_DATA vint
        ];
        for (const buf of invalidCases) {
          spy.mockRejectedValueOnce(Object.assign(new Error('7z exit 2'), { stdout: cleanListing, stderr: '' }));
          await expect(conversions.inspectArchive(buf, { filename: 'corrupt.rar' })).rejects.toBeInstanceOf(
            ConversionFailedError
          );
        }
      } finally {
        spy.mockRestore();
      }
    });

    oracleTest(
      'classifies the real-world rarfile-rar3-old.rar corpus sample as 422 #missing-archive-volume naming rarfile-rar3-old.r00',
      ['7z'],
      async (ctx) => {
        const sample = await requireRealworldSample(ctx, 'rarfile-rar3-old.rar');
        const alice = await makeUser('rar3_realworld');
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(sample.bytes)], { type: 'application/vnd.rar' }), 'rarfile-rar3-old.rar');
        const res = await inspectRoute(
          new NextRequest(ROUTE_URL, {
            method: 'POST',
            headers: alice.headers,
            body: form,
          })
        );
        expect(res.status).toBe(422);
        const problem = (await res.json()) as { type: string; title: string; detail: string };
        expect(problem.type).toBe(`${PROBLEM_TYPE_BASE}missing-archive-volume`);
        expect(problem.title).toBe('Missing Archive Volume');
        expect(problem.detail).toContain('rarfile-rar3-old.r00');
      }
    );
  });
});
