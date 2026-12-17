import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { FileRetentionLedger, setRetentionLedger } from '../../src/lib/storage/retention-ledger';

/**
 * Gives every test file its own retention ledger and storage directory. Several tests submit jobs on a fixed upload
 * key, and a hold on it that no job ended would otherwise stay in the ledger under `.easyconvert/storage` and count
 * against the cap of holds on one file in the next run, or in a test file that sweeps. Test files run in parallel
 * processes, so sharing the default storage directory also lets a temporary file another file is writing appear in a
 * test that asserts its own writes leave none behind.
 */
const previousStorageDir = process.env.EASYCONVERT_STORAGE_DIR;
const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-test-store-'));
const ledgerDir = path.join(baseDir, 'ledger');
const storageDir = path.join(baseDir, 'storage');
process.env.EASYCONVERT_STORAGE_DIR = storageDir;
const isolatedLedger = new FileRetentionLedger(ledgerDir);
setRetentionLedger(isolatedLedger);

/**
 * Puts the ledger of this test file back after a test replaced it. `setRetentionLedger(undefined)` would select the
 * shared default under `.easyconvert/storage` for the rest of the file.
 */
export function restoreIsolatedRetentionLedger(): void {
  setRetentionLedger(isolatedLedger);
}

beforeAll(async () => {
  if (process.env.EASYCONVERT_REDIS_SUITE_FLUSH !== '1' || !process.env.REDIS_URL) return;
  const { default: Redis } = await import('ioredis');
  const client = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  try {
    await client.connect();
    await client.flushdb();
  } finally {
    await client.quit().catch(() => client.disconnect());
  }
});

afterAll(() => {
  setRetentionLedger(undefined);
  if (previousStorageDir === undefined) delete process.env.EASYCONVERT_STORAGE_DIR;
  else process.env.EASYCONVERT_STORAGE_DIR = previousStorageDir;
  // The storage directory stays: an asynchronous read started by a test can still open a file in it after the test
  // and its hooks finished (for example a read stream destroyed before its open completed), so removing it here makes
  // that open fail with ENOENT. Each file has a directory of its own, and the OS temporary directory cleans it up.
});
