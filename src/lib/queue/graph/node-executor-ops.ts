import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { Job } from '../bullmq-engine';
import type { IStorageBackend, StoredObject } from '../../storage/types';
import { PayloadTooLargeForMemoryError, getMaxInMemoryBytes } from '../../storage/errors';
import type { ConversionEnginePort, EngineResult, VfsPayload } from '../engine-port';
import { nodeOutputKey, sanitizeNodeOutputFilename } from './node-jobs';
import { applyPdfWatermark, create7zArchiveAsync, createTarArchive, createZipArchive } from '../../conversions';
import {
  MAX_STITCH_BUFFER_SIZE,
  MultiVolumeBufferOverflowError,
  isSplitArchive,
  validateAndSortSplitParts,
  validateMultiVolumeSequence,
} from '../../conversions/archive-split';
import type { PdfAccess } from '../../conversions/pdf-access';
import { applyImageWatermark, IMAGE_WATERMARK_FORMATS } from '../../conversions/image-watermark';
import { applyVideoWatermark, VIDEO_WATERMARK_FORMATS } from '../../conversions/video-watermark';
import { decodeTextInput } from '../../conversions/text-input';
import { resolveArchiveCompressionLevel } from '../../conversions/archive-compression-level';
import { gzipInBlocks } from '../../conversions/deflate-blocks';
import { compressBzip2Async } from '../../conversions/bzip2';
import { canConvertPair } from '../../conversions/route-formats';
import { mergePdfBuffers } from '../../jobs';
import { ARCHIVE_CREATE_FORMATS, MERGE_FORMATS } from '../../jobs/graph-operations';
import { getFormatByExtension } from '../../registry';
import {
  ConversionFailedError,
  type ConversionJobData,
  type ConversionJobResult,
  type ConversionOptions,
  type PdfWatermarkOptions,
  UnknownArtifactFormatError,
  UnsupportedOptionError,
} from '../../types';
import { jobDeadlineAt } from '../job-deadline';
import { JOB_DEADLINE_AT, remainingJobMs } from '../../conversions/job-time';
import type { GraphNode } from './types';

export const NODE_INTERMEDIATE_TTL_MS = 24 * 60 * 60 * 1000;
const COMPOUND_EXTENSION_PARTS = 2;

export function lookupRegistryMimeTypeOfFilename(filename: string): string | undefined {
  const parts = filename.toLowerCase().split('.');
  const candidates: string[] = [];
  if (parts.length > COMPOUND_EXTENSION_PARTS) {
    candidates.push(parts.slice(-COMPOUND_EXTENSION_PARTS).join('.'));
  }
  if (parts.length > 1) {
    candidates.push(parts[parts.length - 1]);
  }
  for (const candidate of candidates) {
    const definition = getFormatByExtension(candidate);
    if (definition) {
      return definition.mimeType;
    }
  }
  return undefined;
}

export function registryMimeType(formatId: string): string {
  const definition = getFormatByExtension(formatId);
  if (!definition) {
    throw new UnknownArtifactFormatError(formatId);
  }
  return definition.mimeType;
}

export function resolveNodeFilename(
  requestedFilename: string | undefined,
  defaultFilename: string,
  fallbackExt: string | undefined,
  index = 0,
  total = 1
): string {
  const baseDefault = sanitizeNodeOutputFilename(defaultFilename, fallbackExt ? `output.${fallbackExt}` : 'output.bin');
  if (!requestedFilename || !requestedFilename.trim()) {
    return baseDefault;
  }
  let safe = sanitizeNodeOutputFilename(requestedFilename, baseDefault);
  if (fallbackExt && lookupRegistryMimeTypeOfFilename(safe) === undefined) {
    safe = sanitizeNodeOutputFilename(`${safe}.${fallbackExt}`, baseDefault);
  }
  if (total > 1) {
    const ext = path.posix.extname(safe);
    const stem = ext ? safe.slice(0, -ext.length) : safe;
    safe = sanitizeNodeOutputFilename(`${stem}_${index + 1}${ext}`, baseDefault);
  }
  return safe;
}

export async function bundleMultipleExportArtifacts(
  storage: IStorageBackend,
  inputArtifacts: readonly string[],
  signal: AbortSignal,
  zipFilename: string
): Promise<Buffer> {
  const maxBytes = getMaxInMemoryBytes();
  let totalBytes = 0;
  const files: Array<{ filename: string; buffer: Buffer }> = [];
  const usedNames = new Set<string>();
  for (const [index, inputKey] of inputArtifacts.entries()) {
    signal.throwIfAborted();
    const stored = await storage.getObject(inputKey);
    if (!stored) continue;
    try {
      totalBytes += stored.buffer.length;
      if (totalBytes > maxBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: totalBytes, limit: maxBytes });
      }
      let entryName = sanitizeNodeOutputFilename(stored.filename || path.basename(inputKey), `file_${index + 1}.bin`);
      if (usedNames.has(entryName)) {
        const ext = path.posix.extname(entryName);
        const stem = ext ? entryName.slice(0, -ext.length) : entryName;
        entryName = sanitizeNodeOutputFilename(`${stem}_${index + 1}${ext}`, `file_${index + 1}.bin`);
      }
      usedNames.add(entryName);
      files.push({ filename: entryName, buffer: stored.buffer });
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }
  const zipRes = await createZipArchive(files, {}, zipFilename);
  return zipRes.buffer;
}

export interface NodeOpRuntime {
  graphId: string;
  nodeId: string;
  inputArtifacts: string[];
  storage: IStorageBackend;
  engine: ConversionEnginePort;
  attemptSignal: AbortSignal;
  attemptToken?: string;
  fileDurations: number[];
  artifactExtension: (filename: string | undefined, key: string, overrideFormat?: string) => string;
  resolveInputPayload: (stored: StoredObject, engineName: string) => Buffer | VfsPayload;
  discardOutputFile: (filePath: string | undefined, keptPath?: string) => void;
  pdfAccessOf: (options: { password?: string; confirmEditRights?: boolean } | undefined, signal: AbortSignal) => PdfAccess;
  mergePasswordsFor: (
    graphId: string,
    node: { input?: string | string[]; options?: { passwords?: unknown } },
    artifacts: string[]
  ) => Promise<Array<string | null> | undefined>;
  requireTargetFormat: (node: { op?: string; targetFormat?: unknown; options?: unknown }, nodeId: string) => string;
}

async function applyWatermarkByFormat(
  ext: string,
  buffer: Buffer,
  watermarkOpts: PdfWatermarkOptions,
  nodeOptions: ConversionOptions | undefined,
  runtime: NodeOpRuntime,
  deadlineAt: number | undefined
): Promise<Buffer> {
  if (ext === 'pdf') {
    return applyPdfWatermark(buffer, watermarkOpts, runtime.pdfAccessOf(nodeOptions, runtime.attemptSignal));
  }
  if (IMAGE_WATERMARK_FORMATS.has(ext)) {
    return applyImageWatermark(buffer, ext, watermarkOpts, runtime.attemptSignal);
  }
  if (VIDEO_WATERMARK_FORMATS.has(ext)) {
    return applyVideoWatermark(buffer, ext, watermarkOpts, {
      signal: runtime.attemptSignal,
      timeoutMs: remainingJobMs({ [JOB_DEADLINE_AT]: deadlineAt }),
    });
  }
  throw new UnsupportedOptionError(`Operation "watermark" does not support format "${ext}".`);
}

export async function runWatermarkNode(
  runtime: NodeOpRuntime,
  node: GraphNode & { op: 'watermark' },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log' | 'opts'>
): Promise<string[]> {
  if (runtime.inputArtifacts.length === 0) {
    throw new Error(`Node "${runtime.nodeId}" has no input artifacts from upstream`);
  }
  const watermarkOpts = (node.options?.watermark ?? node.options ?? {}) as PdfWatermarkOptions;
  const deadlineAt = jobDeadlineAt({ signal: runtime.attemptSignal, opts: job.opts });
  const outputKeys: string[] = [];
  for (const [index, inputKey] of runtime.inputArtifacts.entries()) {
    runtime.attemptSignal.throwIfAborted();
    const stored = await runtime.storage.getObject(inputKey);
    if (!stored) throw new Error(`Input artifact "${inputKey}" not found in storage`);
    try {
      if (stored.size > getMaxInMemoryBytes()) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: getMaxInMemoryBytes() });
      }
      const ext = runtime.artifactExtension(stored.filename, inputKey, node.inputFormat);
      const outBuf = await applyWatermarkByFormat(ext, stored.buffer, watermarkOpts, node.options, runtime, deadlineAt);
      const outFilename = resolveNodeFilename(
        node.filename,
        stored.filename || path.basename(inputKey),
        ext,
        index,
        runtime.inputArtifacts.length
      );
      const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, index, outFilename, runtime.attemptToken);
      const outMimeType =
        stored.mimeType && stored.mimeType !== 'application/octet-stream'
          ? stored.mimeType
          : (getFormatByExtension(ext)?.mimeType ?? stored.mimeType);
      await runtime.storage.saveObject(outKey, outBuf, outMimeType, outFilename, NODE_INTERMEDIATE_TTL_MS);
      outputKeys.push(outKey);
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }
  await job.log(`Node "${runtime.nodeId}" applied watermark to ${runtime.inputArtifacts.length} artifact(s)`);
  return outputKeys;
}

async function convertArtifactToPdfForMerge(
  runtime: NodeOpRuntime,
  stored: StoredObject,
  inputKey: string,
  inputExt: string,
  nodeOptions: ConversionOptions | undefined,
  maxMemBytes: number
): Promise<Buffer> {
  if (!canConvertPair(inputExt, 'pdf')) {
    throw new ConversionFailedError(
      `Merge node "${runtime.nodeId}" received "${inputExt}" which cannot be converted to "pdf" for merging`
    );
  }
  const safeInputName = sanitizeNodeOutputFilename(stored.filename || path.basename(inputKey), `input.${inputExt}`);
  const payload = runtime.resolveInputPayload(stored, runtime.engine.name);
  const fileStart = Date.now();
  const convRes: EngineResult = await runtime.engine.convert(
    payload,
    inputExt,
    'pdf',
    { ...(nodeOptions || {}), signal: runtime.attemptSignal },
    safeInputName
  );
  runtime.fileDurations.push(Date.now() - fileStart);
  try {
    let convertedBuf: Buffer;
    if (convRes.buffer) {
      convertedBuf = convRes.buffer;
    } else if (convRes.filePath) {
      const stat = fs.statSync(convRes.filePath);
      if (stat.size > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: stat.size, limit: maxMemBytes });
      }
      convertedBuf = fs.readFileSync(convRes.filePath);
    } else {
      throw new ConversionFailedError(`Merge node "${runtime.nodeId}" failed to convert "${inputKey}" to PDF`);
    }
    if (convertedBuf.length === 0) {
      throw new ConversionFailedError(`Merge node "${runtime.nodeId}" converted "${inputKey}" to an empty PDF`);
    }
    return convertedBuf;
  } finally {
    runtime.discardOutputFile(convRes.filePath, stored.filePath);
  }
}

async function runPdfMergeNode(runtime: NodeOpRuntime, node: GraphNode & { op: 'merge' }): Promise<string[]> {
  const pdfBuffers: Buffer[] = [];
  const inputNames: Array<string | undefined> = [];
  const rawPasswords = await runtime.mergePasswordsFor(runtime.graphId, node, runtime.inputArtifacts);
  const resolvedPasswords: Array<string | null> | undefined = rawPasswords ? [] : undefined;
  const maxMemBytes = getMaxInMemoryBytes();
  let totalPdfBytes = 0;

  for (const [index, inputKey] of runtime.inputArtifacts.entries()) {
    runtime.attemptSignal.throwIfAborted();
    const stored = await runtime.storage.getObject(inputKey);
    if (!stored) throw new Error(`Input artifact "${inputKey}" not found in storage`);
    try {
      if (stored.size > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: maxMemBytes });
      }
      const inputExt = runtime.artifactExtension(stored.filename, inputKey, node.inputFormat);
      let partBuf: Buffer;
      if (inputExt === 'pdf') {
        if (stored.buffer.length === 0) {
          throw new ConversionFailedError(`Merge node "${runtime.nodeId}" input "${inputKey}" is empty`);
        }
        partBuf = stored.buffer;
        resolvedPasswords?.push(rawPasswords![index] ?? null);
      } else {
        partBuf = await convertArtifactToPdfForMerge(runtime, stored, inputKey, inputExt, node.options, maxMemBytes);
        resolvedPasswords?.push(null);
      }
      totalPdfBytes += partBuf.length;
      if (totalPdfBytes > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: totalPdfBytes, limit: maxMemBytes });
      }
      pdfBuffers.push(partBuf);
      inputNames.push(stored.filename);
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }

  const mergedBuf = await mergePdfBuffers(pdfBuffers, {
    passwords: resolvedPasswords,
    confirmEditRights: node.options?.confirmEditRights,
    signal: runtime.attemptSignal,
    names: inputNames,
  });
  const outFilename = resolveNodeFilename(node.filename, 'merged.pdf', 'pdf');
  const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename, runtime.attemptToken);
  await runtime.storage.saveObject(outKey, mergedBuf, registryMimeType('pdf'), outFilename, NODE_INTERMEDIATE_TTL_MS);
  return [outKey];
}

async function writeAllToHandle(handle: fs.promises.FileHandle, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (bytesWritten <= 0) {
      throw new Error('Failed to write merged text output to disk.');
    }
    offset += bytesWritten;
  }
}

async function runTextMergeNode(
  runtime: NodeOpRuntime,
  node: GraphNode & { op: 'merge' },
  targetFmt: string
): Promise<string[]> {
  const maxMemBytes = getMaxInMemoryBytes();
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'easyconvert-text-merge-'));
  await fs.promises.chmod(tempDir, 0o700).catch(() => undefined);
  const outFilename = resolveNodeFilename(node.filename, `merged.${targetFmt}`, targetFmt);
  const mergedPath = path.join(tempDir, 'merged.out');
  const separatorBuf = Buffer.from('\n\n', 'utf-8');
  let totalInputBytes = 0;
  let totalOutputBytes = 0;
  let handle: fs.promises.FileHandle | undefined;

  try {
    handle = await fs.promises.open(mergedPath, 'wx', 0o600);
    for (const [index, inputKey] of runtime.inputArtifacts.entries()) {
      runtime.attemptSignal.throwIfAborted();
      const stored = await runtime.storage.getObject(inputKey);
      if (!stored) throw new Error(`Input artifact "${inputKey}" not found in storage`);
      try {
        const inputExt = runtime.artifactExtension(stored.filename, inputKey, node.inputFormat);
        if (inputExt !== targetFmt) {
          throw new ConversionFailedError(`Merge node "${runtime.nodeId}" received a "${inputExt}" input; expected "${targetFmt}"`);
        }
        if (stored.size > maxMemBytes) {
          throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: maxMemBytes });
        }
        if (stored.size === 0) {
          throw new ConversionFailedError(`Merge node "${runtime.nodeId}" input "${inputKey}" is empty`);
        }
        totalInputBytes += stored.size;
        if (totalInputBytes > maxMemBytes) {
          throw new PayloadTooLargeForMemoryError(undefined, { size: totalInputBytes, limit: maxMemBytes });
        }
        const rawBuf = stored.buffer;
        if (rawBuf.length === 0) {
          throw new ConversionFailedError(`Merge node "${runtime.nodeId}" input "${inputKey}" is empty`);
        }
        const decodedBuf = Buffer.from(decodeTextInput(rawBuf), 'utf-8');
        const addedBytes = (index > 0 ? separatorBuf.length : 0) + decodedBuf.length;
        totalOutputBytes += addedBytes;
        if (totalOutputBytes > maxMemBytes) {
          throw new PayloadTooLargeForMemoryError(undefined, { size: totalOutputBytes, limit: maxMemBytes });
        }
        if (index > 0) {
          await writeAllToHandle(handle, separatorBuf);
        }
        await writeAllToHandle(handle, decodedBuf);
      } finally {
        await stored.release?.().catch(() => undefined);
      }
    }

    await handle.close();
    handle = undefined;

    const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename, runtime.attemptToken);
    const mimeType = registryMimeType(targetFmt);
    if (typeof runtime.storage.saveObjectFromFile === 'function') {
      await runtime.storage.saveObjectFromFile(
        outKey,
        mergedPath,
        mimeType,
        outFilename,
        NODE_INTERMEDIATE_TTL_MS,
        runtime.attemptSignal
      );
    } else {
      const mergedBuf = await fs.promises.readFile(mergedPath);
      await runtime.storage.saveObject(outKey, mergedBuf, mimeType, outFilename, NODE_INTERMEDIATE_TTL_MS);
    }
    return [outKey];
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runMergeNode(runtime: NodeOpRuntime, node: GraphNode & { op: 'merge' }): Promise<string[]> {
  if (runtime.inputArtifacts.length === 0) {
    throw new Error(`Node "${runtime.nodeId}" has no input artifacts from upstream`);
  }
  const targetFmt = runtime.requireTargetFormat(node, runtime.nodeId);
  if (!MERGE_FORMATS.has(targetFmt)) {
    throw new ConversionFailedError(`Merge node "${runtime.nodeId}" cannot produce "${targetFmt}"`);
  }
  if (targetFmt === 'pdf') {
    return runPdfMergeNode(runtime, node);
  }
  return runTextMergeNode(runtime, node, targetFmt);
}

export async function runArchiveCreateNode(
  runtime: NodeOpRuntime,
  node: GraphNode & { op: 'archive.create' },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>
): Promise<string[]> {
  if (runtime.inputArtifacts.length === 0) {
    throw new Error(`archive.create node "${runtime.nodeId}" has no input artifacts to bundle`);
  }
  const targetFmt = runtime.requireTargetFormat(node, runtime.nodeId);
  if (targetFmt === 'rar') {
    throw new ConversionFailedError(
      "Target archive format 'rar' creation is not supported. RAR archive creation has been removed per D8; please use ZIP, 7z, or TAR."
    );
  }
  const maxMemBytes = getMaxInMemoryBytes();
  let totalInputBytes = 0;
  const filesToArchive: { filename: string; buffer: Buffer }[] = [];
  for (const inputKey of runtime.inputArtifacts) {
    runtime.attemptSignal.throwIfAborted();
    const stored = await runtime.storage.getObject(inputKey);
    if (!stored) throw new Error(`Artifact "${inputKey}" not found in storage`);
    try {
      if (stored.size > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: maxMemBytes });
      }
      if (totalInputBytes + stored.size > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: totalInputBytes + stored.size, limit: maxMemBytes });
      }
      const buf = stored.buffer;
      totalInputBytes += buf.length;
      if (totalInputBytes > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: totalInputBytes, limit: maxMemBytes });
      }
      filesToArchive.push({ filename: stored.filename || path.basename(inputKey), buffer: buf });
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }

  let archiveBuf: Buffer;
  if (targetFmt === 'zip') {
    archiveBuf = (await createZipArchive(filesToArchive, node.options || {}, 'bundle.zip')).buffer;
  } else if (targetFmt === 'tar' || targetFmt === 'tar.gz' || targetFmt === 'tar.bz2') {
    const tarRes = createTarArchive(filesToArchive, node.options || {}, 'bundle.tar');
    if (targetFmt === 'tar.gz') {
      archiveBuf = await gzipInBlocks(tarRes.buffer, resolveArchiveCompressionLevel(node.options?.compressionLevel));
      runtime.attemptSignal.throwIfAborted();
    } else if (targetFmt === 'tar.bz2') {
      archiveBuf = await compressBzip2Async(tarRes.buffer, { signal: runtime.attemptSignal });
    } else {
      archiveBuf = tarRes.buffer;
    }
  } else if (targetFmt === '7z') {
    archiveBuf = (await create7zArchiveAsync(filesToArchive, node.options || {}, 'bundle.7z', { signal: runtime.attemptSignal })).buffer;
  } else {
    throw new ConversionFailedError(
      `archive.create node "${runtime.nodeId}" cannot produce "${targetFmt}"; supported: ${[...ARCHIVE_CREATE_FORMATS].join(', ')}`
    );
  }

  const outFilename = resolveNodeFilename(node.filename, `bundle.${targetFmt}`, targetFmt);
  const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename, runtime.attemptToken);
  await runtime.storage.saveObject(outKey, archiveBuf, registryMimeType(targetFmt), outFilename, NODE_INTERMEDIATE_TTL_MS);
  await job.log(`Created archive with ${filesToArchive.length} file(s): ${outKey}`);
  return [outKey];
}

interface ArchivePartMeta {
  key: string;
  filename: string;
  sizeBytes: number;
}

interface StitchBufferState {
  buf: Buffer;
  offset: number;
}

function assertMultiVolumeWithinLimits(totalBytes: number, maxMemBytes: number): void {
  if (!Number.isFinite(totalBytes) || totalBytes < 0 || totalBytes > MAX_STITCH_BUFFER_SIZE) {
    throw new MultiVolumeBufferOverflowError(Number.isFinite(totalBytes) ? totalBytes : MAX_STITCH_BUFFER_SIZE + 1, MAX_STITCH_BUFFER_SIZE);
  }
  if (totalBytes > maxMemBytes) {
    throw new PayloadTooLargeForMemoryError(undefined, { size: totalBytes, limit: maxMemBytes });
  }
}

async function inspectArchivePartMeta(key: string, storage: IStorageBackend): Promise<ArchivePartMeta> {
  if (typeof storage.stat === 'function') {
    const stat = await storage.stat(key);
    if (!stat) throw new Error(`Archive artifact "${key}" not found`);
    return { key, filename: stat.filename || path.basename(key), sizeBytes: stat.size };
  }
  const stored = await storage.getObject(key);
  if (!stored) throw new Error(`Archive artifact "${key}" not found`);
  try {
    return { key, filename: stored.filename || path.basename(key), sizeBytes: stored.size };
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

function copyIntoStitchState(state: StitchBufferState, chunk: Uint8Array, maxMemBytes: number): void {
  const nextOffset = state.offset + chunk.byteLength;
  assertMultiVolumeWithinLimits(nextOffset, maxMemBytes);
  if (nextOffset > state.buf.length) {
    const grown = Buffer.allocUnsafe(nextOffset);
    state.buf.copy(grown, 0, 0, state.offset);
    state.buf = grown;
  }
  Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(state.buf, state.offset);
  state.offset = nextOffset;
}

async function appendPartToStitchState(
  key: string,
  storage: IStorageBackend,
  state: StitchBufferState,
  maxMemBytes: number,
  signal?: AbortSignal
): Promise<void> {
  if (typeof storage.openReadStream === 'function') {
    const stream = (await storage.openReadStream(key)) as Readable | null;
    if (!stream) throw new Error(`Archive artifact "${key}" not found`);
    try {
      for await (const raw of stream) {
        signal?.throwIfAborted();
        const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
        if (chunk.byteLength > 0) copyIntoStitchState(state, chunk, maxMemBytes);
      }
    } finally {
      (stream as { destroy?: () => void }).destroy?.();
    }
    return;
  }
  const stored = await storage.getObject(key);
  if (!stored) throw new Error(`Archive artifact "${key}" not found`);
  try {
    const buf = stored.buffer;
    const bufLen = buf instanceof Uint8Array ? buf.byteLength : (buf as { length?: number }).length ?? 0;
    assertMultiVolumeWithinLimits(state.offset + Math.max(stored.size, bufLen), maxMemBytes);
    if (bufLen > 0) copyIntoStitchState(state, buf, maxMemBytes);
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

/**
 * Loads one archive artifact or stitches a multi-volume sequence with fail-closed metadata size pre-checks,
 * sequence validation before reading buffers, single-buffer sequential stitching, and deterministic release.
 */
export async function loadBoundedArchiveExtractSource(
  inputArtifacts: string[],
  storage: IStorageBackend,
  signal?: AbortSignal
): Promise<{ archiveBuffer: Buffer; effectiveFilename: string }> {
  const maxMemBytes = getMaxInMemoryBytes();

  if (inputArtifacts.length > 1) {
    const specs: ArchivePartMeta[] = [];
    const keyByFilename = new Map<string, string>();
    let declaredTotal = 0;

    for (const key of inputArtifacts) {
      signal?.throwIfAborted();
      const meta = await inspectArchivePartMeta(key, storage);
      declaredTotal += meta.sizeBytes;
      assertMultiVolumeWithinLimits(declaredTotal, maxMemBytes);
      specs.push(meta);
      if (!keyByFilename.has(meta.filename)) {
        keyByFilename.set(meta.filename, key);
      }
    }

    const { sortedParts, metadata } = validateAndSortSplitParts(
      specs.map((spec) => ({ filename: spec.filename, sizeBytes: spec.sizeBytes }))
    );

    const state: StitchBufferState = {
      buf: declaredTotal > 0 ? Buffer.allocUnsafe(declaredTotal) : Buffer.alloc(0),
      offset: 0,
    };
    for (const part of sortedParts) {
      signal?.throwIfAborted();
      const key = keyByFilename.get(part.filename);
      if (!key) throw new Error(`Archive artifact for part "${part.filename}" not found`);
      await appendPartToStitchState(key, storage, state, maxMemBytes, signal);
    }
    return {
      archiveBuffer: state.offset === state.buf.length ? state.buf : state.buf.subarray(0, state.offset),
      effectiveFilename: metadata.baseFilename,
    };
  }

  signal?.throwIfAborted();
  const archiveKey = inputArtifacts[0];
  if (typeof storage.stat === 'function') {
    const stat = await storage.stat(archiveKey);
    if (!stat) throw new Error(`Archive artifact "${archiveKey}" not found`);
    if (stat.size > maxMemBytes) {
      throw new PayloadTooLargeForMemoryError(undefined, { size: stat.size, limit: maxMemBytes });
    }
  }
  const stored = await storage.getObject(archiveKey);
  if (!stored) {
    throw new Error(`Archive artifact "${archiveKey}" not found`);
  }
  try {
    if (stored.size > maxMemBytes) {
      throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: maxMemBytes });
    }
    const effectiveFilename = stored.filename || archiveKey;
    if (isSplitArchive(effectiveFilename)) {
      validateMultiVolumeSequence([effectiveFilename]);
    }
    const archiveBuffer = stored.buffer;
    if (archiveBuffer.length > maxMemBytes) {
      throw new PayloadTooLargeForMemoryError(undefined, { size: archiveBuffer.length, limit: maxMemBytes });
    }
    return { archiveBuffer, effectiveFilename };
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}
