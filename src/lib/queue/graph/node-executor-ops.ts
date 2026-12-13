import fs from 'node:fs';
import path from 'node:path';
import type { Job } from '../bullmq-engine';
import type { IStorageBackend, StoredObject } from '../../storage/types';
import { PayloadTooLargeForMemoryError, getMaxInMemoryBytes } from '../../storage/errors';
import type { ConversionEnginePort, EngineResult, VfsPayload } from '../engine-port';
import { nodeOutputKey, sanitizeNodeOutputFilename } from './node-jobs';
import { applyPdfWatermark, create7zArchiveAsync, createTarArchive, createZipArchive } from '../../conversions';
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
    return applyImageWatermark(buffer, ext, watermarkOpts);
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
      const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, index, outFilename);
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
  const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename);
  await runtime.storage.saveObject(outKey, mergedBuf, registryMimeType('pdf'), outFilename, NODE_INTERMEDIATE_TTL_MS);
  return [outKey];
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
  const inputs = await Promise.all(
    runtime.inputArtifacts.map(async (inputKey) => {
      const stored = await runtime.storage.getObject(inputKey);
      if (!stored) throw new Error(`Input artifact "${inputKey}" not found in storage`);
      const inputExt = runtime.artifactExtension(stored.filename, inputKey, node.inputFormat);
      if (inputExt !== targetFmt) {
        throw new ConversionFailedError(`Merge node "${runtime.nodeId}" received a "${inputExt}" input; expected "${targetFmt}"`);
      }
      if (stored.buffer.length === 0) {
        throw new ConversionFailedError(`Merge node "${runtime.nodeId}" input "${inputKey}" is empty`);
      }
      return stored;
    })
  );
  try {
    const mergedBuf = Buffer.from(inputs.map((stored) => decodeTextInput(stored.buffer)).join('\n\n'), 'utf-8');
    const outFilename = resolveNodeFilename(node.filename, `merged.${targetFmt}`, targetFmt);
    const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename);
    await runtime.storage.saveObject(outKey, mergedBuf, registryMimeType(targetFmt), outFilename, NODE_INTERMEDIATE_TTL_MS);
    return [outKey];
  } finally {
    await Promise.all(inputs.map((stored) => stored.release?.().catch(() => undefined)));
  }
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
      totalInputBytes += stored.buffer.length;
      if (totalInputBytes > maxMemBytes) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: totalInputBytes, limit: maxMemBytes });
      }
      filesToArchive.push({ filename: stored.filename || path.basename(inputKey), buffer: stored.buffer });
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
  const outKey = nodeOutputKey('intermediate', runtime.graphId, runtime.nodeId, 0, outFilename);
  await runtime.storage.saveObject(outKey, archiveBuf, registryMimeType(targetFmt), outFilename, NODE_INTERMEDIATE_TTL_MS);
  await job.log(`Created archive with ${filesToArchive.length} file(s): ${outKey}`);
  return [outKey];
}
