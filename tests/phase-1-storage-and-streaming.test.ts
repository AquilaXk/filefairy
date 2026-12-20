import { describe, it, expect, beforeEach } from 'vitest';
import { s3Storage, storageProvider, globalSharedObjects } from '../src/lib/storage';
import { keyStore } from '../src/lib/api-keys/key-store';
import { StreamingHashAndMetricsTransform } from '../src/lib/streaming/large-payload-streamer';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

describe('Phase 1: Storage Architecture & Streaming Unification (#139)', () => {
  beforeEach(() => {
    globalSharedObjects.clear();
  });

  describe('1. Unified SSOT Storage Provider Interface', () => {
    it('shares object state across s3Storage, globalSharedObjects, and storageProvider without split-brain', async () => {
      const testKey = `test-shared-${Date.now()}.txt`;
      const content = Buffer.from('Enterprise unified storage content');

      // Save via S3 backend
      await s3Storage.saveObject(testKey, content, 'text/plain', 'test.txt', 3600 * 1000);

      // Verify retrieval via SharedObjectStore
      const retrievedViaShared = globalSharedObjects.get(testKey);
      expect(retrievedViaShared).toBeDefined();
      expect(retrievedViaShared?.buffer.toString('utf-8')).toBe('Enterprise unified storage content');
      expect(retrievedViaShared?.size).toBe(content.length);

      // Verify retrieval via unified storageProvider
      const retrievedViaProvider = await storageProvider.getObject(testKey);
      expect(retrievedViaProvider).toBeDefined();
      expect(retrievedViaProvider?.buffer.toString('utf-8')).toBe('Enterprise unified storage content');
    });

    it('makes S3 multipart upload output immediately accessible to worker storageProvider', async () => {
      const filename = 'large_payload.bin';
      const fileData = crypto.randomBytes(64 * 1024);

      // S3 Multipart Upload
      const init = await s3Storage.initiateMultipartUpload(filename, 'application/octet-stream', fileData.length);
      await s3Storage.uploadPart(init.uploadId, 1, fileData);
      const completed = await s3Storage.completeMultipartUpload(init.uploadId);

      // Worker retrieves by completed.key via storageProvider
      const workerFound = await storageProvider.getObject(completed.key);
      expect(workerFound).toBeDefined();
      expect(workerFound?.size).toBe(fileData.length);
      expect(workerFound?.buffer.equals(fileData)).toBe(true);
    });

    it('makes worker storageProvider output immediately retrievable via S3 storage and download route', async () => {
      const resultKey = `results/job_123/output.pdf`;
      const resultData = Buffer.from('%PDF-1.4 mock conversion output %%EOF');

      // Worker saves output via storageProvider
      await storageProvider.saveObject(resultKey, resultData, 'application/pdf', 'output.pdf', 3600 * 1000);

      // S3 download route gets the same object: bytes, name and type as the worker stored them.
      const s3Found = s3Storage.getObject(resultKey);
      expect(s3Found?.buffer.equals(resultData)).toBe(true);
      expect(s3Found?.size).toBe(resultData.length);
      expect(s3Found?.filename).toBe('output.pdf');
      expect(s3Found?.mimeType).toBe('application/pdf');
    });

    it('persists 0-byte buffer to disk volume and allows cross-instance retrieval and deletion', async () => {
      const zeroByteKey = `zero-byte-${Date.now()}.txt`;
      const zeroBuffer = Buffer.alloc(0);

      // Save 0-byte file
      await s3Storage.saveObject(zeroByteKey, zeroBuffer, 'text/plain', 'empty.txt');

      const { SharedObjectStore } = await import('../src/lib/storage/shared-store');
      const replicaStore = new SharedObjectStore();
      const loaded = replicaStore.get(zeroByteKey);

      expect(loaded).toBeDefined();
      expect(loaded?.size).toBe(0);
      expect(loaded?.buffer.length).toBe(0);
      expect(loaded?.filePath).toBeDefined();

      // Deletion removes from disk and memory
      const deleted = await storageProvider.deleteObject(zeroByteKey);
      expect(deleted).toBe(true);
      expect(replicaStore.get(zeroByteKey)).toBeUndefined();
    });
  });

  describe('2. Elimination of Base64 Data URI in user-files.json', () => {
    it('sanitizes data URIs in recordUserFile to prevent RAM and disk JSON bloat', async () => {
      const mockUserId = `usr_${Date.now()}`;
      const mockPayload = Buffer.from('Converted Spreadsheet Output');
      const base64Data = mockPayload.toString('base64');
      const dataUri = `data:text/csv;base64,${base64Data}`;

      const recorded = await keyStore.recordUserFile({
        userId: mockUserId,
        fileName: 'result.csv',
        fromFormat: 'xlsx',
        toFormat: 'csv',
        size: mockPayload.length,
        downloadUrl: dataUri,
      });

      // The recorded downloadUrl must be an endpoint URL, NOT a data: URI
      expect(recorded.downloadUrl.startsWith('data:')).toBe(false);
      expect(recorded.downloadUrl).toContain('/api/storage/file/');

      // The file content should be stored in globalSharedObjects
      const files = await keyStore.listUserFiles(mockUserId);
      expect(files.length).toBeGreaterThan(0);
      const userFile = files.find((f) => f.id === recorded.id);
      expect(userFile).toBeDefined();
      expect(userFile?.downloadUrl.startsWith('data:')).toBe(false);
    });
  });

  describe('3. Unified Streaming Pipeline Integration', () => {
    it('processes chunked streams with StreamingHashAndMetricsTransform accurately', async () => {
      const testData = Buffer.from('Streaming pipeline test data with high throughput');
      const expectedDigest = crypto.createHash('sha256').update(testData).digest('hex');

      const transform = new StreamingHashAndMetricsTransform();
      const readable = Readable.from([testData]);

      await new Promise<void>((resolve, reject) => {
        readable.pipe(transform)
          .on('finish', () => resolve())
          .on('error', reject);
      });

      const metrics = transform.getMetrics();
      expect(metrics.totalBytes).toBe(testData.length);
      expect(metrics.digest).toBe(expectedDigest);
    });
  });
});
