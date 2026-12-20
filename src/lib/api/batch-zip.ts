import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createZipArchive } from '@/lib/conversions/archive';
import { resolveArchiveCompressionLevel } from '@/lib/conversions/archive-compression-level';
import { writeZipFile, type ZipEntryInput } from '@/lib/conversions/zip-writer';
import { storageProvider } from '@/lib/storage';
import { getMaxInMemoryBytes } from '@/lib/storage/errors';
import { ConversionFailedError, PayloadLimitError, type ConversionOptions } from '@/lib/types';

/** Maximum cumulative converted output bytes permitted across one synchronous `/api/convert/batch` request. */
export const MAX_BATCH_OUTPUT_BYTES = 512 * 1024 * 1024;

const BATCH_SCRATCH_PREFIX = 'easyconvert-batch-';
const COMPOUND_ARCHIVE_EXT_PATTERN = /\.(?:tar\.(?:gz|bz2|bz|xz|zst|7z|lz|lzma|lzo|z))$/i;

const batchScratchRegistry = new FinalizationRegistry<string>((dir) => {
  void fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

/** Splits a filename into stem and extension while preserving directory prefixes and compound tar extensions (such as `.tar.gz`). */
export function splitArchiveAwareExtension(filename: string): { stem: string; ext: string } {
  const lastSlash = filename.lastIndexOf('/');
  const dirPrefix = lastSlash >= 0 ? filename.slice(0, lastSlash + 1) : '';
  const base = lastSlash >= 0 ? filename.slice(lastSlash + 1) : filename;
  const compound = base.match(COMPOUND_ARCHIVE_EXT_PATTERN);
  if (compound && compound.index !== undefined && compound.index > 0) {
    return {
      stem: dirPrefix + base.slice(0, compound.index),
      ext: compound[0],
    };
  }
  const lastDot = base.lastIndexOf('.');
  if (lastDot > 0) {
    return {
      stem: dirPrefix + base.slice(0, lastDot),
      ext: base.slice(lastDot),
    };
  }
  return { stem: filename, ext: '' };
}

/** Returns a unique entry name in `usedNames`, preserving compound archive extensions when appending ` (N)`. */
export function deduplicateBatchFilename(rawName: string, usedNames: Set<string>): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '') || 'file';
  let candidate = normalized;
  if (usedNames.has(candidate)) {
    const { stem, ext } = splitArchiveAwareExtension(normalized);
    let counter = 1;
    while (usedNames.has(candidate)) {
      candidate = `${stem} (${counter})${ext}`;
      counter += 1;
    }
  }
  usedNames.add(candidate);
  return candidate;
}

export type StagedBatchPayload =
  | { kind: 'storage'; key: string; size: number }
  | { kind: 'file'; filePath: string; size: number };

export interface BatchZipEntry {
  filename: string;
  payload: StagedBatchPayload;
}

export interface BatchManifestEntry {
  filename: string;
  buffer: Buffer;
}

export class BatchScratchWorkspace {
  private dirPromise?: Promise<string>;
  private dirPath?: string;
  private disposed = false;
  private readonly itemPaths: string[] = [];

  async ensureDir(): Promise<string> {
    if (this.disposed) {
      throw new Error('Batch scratch workspace has already been disposed.');
    }
    if (!this.dirPromise) {
      this.dirPromise = fs.promises
        .mkdtemp(path.join(os.tmpdir(), BATCH_SCRATCH_PREFIX))
        .then(async (dir) => {
          if (this.disposed) {
            await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
            throw new Error('Batch scratch workspace was disposed during initialization.');
          }
          await fs.promises.chmod(dir, 0o700).catch(() => undefined);
          this.dirPath = dir;
          return dir;
        });
    }
    return this.dirPromise;
  }

  async stageBuffer(index: number, buffer: Buffer): Promise<StagedBatchPayload> {
    const dir = await this.ensureDir();
    const filePath = path.join(dir, `item-${index}.bin`);
    await fs.promises.writeFile(filePath, buffer, { mode: 0o600 });
    if (this.disposed) {
      await fs.promises.unlink(filePath).catch(() => undefined);
      throw new Error('Batch scratch workspace was disposed while staging output.');
    }
    this.itemPaths.push(filePath);
    return { kind: 'file', filePath, size: buffer.length };
  }

  async zipOutputPath(): Promise<string> {
    const dir = await this.ensureDir();
    return path.join(dir, 'filefairy_batch.zip');
  }

  async removeStagedItems(): Promise<void> {
    const toDelete = this.itemPaths.splice(0);
    await Promise.all(toDelete.map((filePath) => fs.promises.unlink(filePath).catch(() => undefined)));
  }

  takeDirectoryOwnership(): string | undefined {
    const dir = this.dirPath;
    this.dirPath = undefined;
    this.dirPromise = undefined;
    this.disposed = true;
    return dir;
  }

  async cleanup(): Promise<void> {
    this.disposed = true;
    const pendingDir = this.dirPromise;
    const dir = this.dirPath ?? (pendingDir ? await pendingDir.catch(() => undefined) : undefined);
    this.dirPath = undefined;
    this.dirPromise = undefined;
    this.itemPaths.length = 0;
    if (dir) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function* streamPayloadChunks(payload: StagedBatchPayload): AsyncGenerator<Uint8Array, void, undefined> {
  let nodeStream: Readable | null;
  if (payload.kind === 'storage') {
    nodeStream = (await storageProvider.openReadStream(payload.key)) as Readable | null;
    if (!nodeStream) {
      throw new ConversionFailedError('Worker completed conversion without a readable output object.');
    }
  } else {
    nodeStream = fs.createReadStream(payload.filePath);
  }
  try {
    for await (const chunk of nodeStream) {
      yield chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
    }
  } finally {
    (nodeStream as { destroy?: () => void }).destroy?.();
  }
}

async function readStagedPayloadBuffer(payload: StagedBatchPayload): Promise<Buffer> {
  if (payload.kind === 'file') {
    return fs.promises.readFile(payload.filePath);
  }
  const stored = await storageProvider.getObject(payload.key);
  if (!stored) {
    throw new ConversionFailedError('Worker completed conversion without a readable output object.');
  }
  try {
    return Buffer.from(stored.buffer);
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

/**
 * Streams a disk ZIP file lazily on first pull and removes its scratch directory as soon as the stream ends,
 * errors, cancels, or is garbage-collected without being read.
 */
export function createAutoCleanupFileStream(filePath: string, cleanupDir: string): ReadableStream<Uint8Array> {
  let cleaned = false;
  let readStream: fs.ReadStream | undefined;
  let iterator: AsyncIterator<Buffer | string> | undefined;
  const registryToken = {};

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    batchScratchRegistry.unregister(registryToken);
    if (readStream && !readStream.destroyed) {
      readStream.destroy();
    }
    await fs.promises.rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!iterator) {
          readStream = fs.createReadStream(filePath);
          iterator = readStream[Symbol.asyncIterator]();
        }
        const next = await iterator.next();
        if (next.done) {
          await cleanup();
          controller.close();
          return;
        }
        const chunk = next.value;
        controller.enqueue(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk));
      } catch (err) {
        await cleanup();
        controller.error(err);
      }
    },
    async cancel() {
      if (iterator?.return) {
        await iterator.return().catch(() => undefined);
      }
      await cleanup();
    },
  });

  batchScratchRegistry.register(stream, cleanupDir, registryToken);
  return stream;
}

export type BuiltBatchArchive =
  | { kind: 'file'; zipPath: string; size: number }
  | { kind: 'buffer'; buffer: Buffer; size: number };

/**
 * Builds the batch ZIP archive. Unencrypted archives stream each staged disk/storage entry through `writeZipFile`
 * so the web process never holds all converted outputs or the finished ZIP in memory; password-encrypted archives
 * delegate to `createZipArchive` within `getMaxInMemoryBytes()`.
 */
export async function buildBatchZipArchive(
  workspace: BatchScratchWorkspace,
  entries: readonly BatchZipEntry[],
  manifests: readonly BatchManifestEntry[],
  options: ConversionOptions
): Promise<BuiltBatchArchive> {
  if (options.password) {
    const maxMemBytes = getMaxInMemoryBytes();
    const totalBytes =
      entries.reduce((sum, entry) => sum + entry.payload.size, 0) +
      manifests.reduce((sum, manifest) => sum + manifest.buffer.length, 0);
    if (totalBytes > maxMemBytes) {
      throw new PayloadLimitError(
        `Total password-protected batch output size (${totalBytes} bytes) exceeds the ${maxMemBytes} byte in-memory limit.`
      );
    }
    const files: { filename: string; buffer: Buffer }[] = [];
    for (const entry of entries) {
      files.push({ filename: entry.filename, buffer: await readStagedPayloadBuffer(entry.payload) });
    }
    for (const manifest of manifests) {
      files.push({ filename: manifest.filename, buffer: manifest.buffer });
    }
    const zipResult = await createZipArchive(files, options, 'filefairy_batch.zip');
    return { kind: 'buffer', buffer: zipResult.buffer, size: zipResult.size };
  }

  const zipPath = await workspace.zipOutputPath();
  const level = resolveArchiveCompressionLevel(options.compressionLevel);
  async function* zipEntries(): AsyncGenerator<ZipEntryInput, void, undefined> {
    for (const entry of entries) {
      yield {
        name: entry.filename,
        data: streamPayloadChunks(entry.payload),
        declaredSize: entry.payload.size,
        method: 'auto',
        level,
      };
    }
    for (const manifest of manifests) {
      yield {
        name: manifest.filename,
        data: manifest.buffer,
        method: 'auto',
        level,
      };
    }
  }
  await writeZipFile(zipPath, zipEntries(), { defaultLevel: level });
  const stat = await fs.promises.stat(zipPath);
  return { kind: 'file', zipPath, size: stat.size };
}
