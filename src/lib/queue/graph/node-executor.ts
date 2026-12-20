import fs from 'node:fs';
import path from 'node:path';
import { baseCredits, minuteSurcharge } from '../../billing/credits';
import { Readable } from 'node:stream';
import type { Job } from '../bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '../../types';
import { storageProvider } from '../../storage';
import { PayloadTooLargeForMemoryError, getMaxInMemoryBytes } from '../../storage/errors';
import { scopeStorageObjects } from '../../storage/scoped-storage';
import type { IStorageBackend, StoredObject } from '../../storage/types';
import type { ConversionEnginePort, EngineResult, VfsPayload } from '../engine-port';
import { dispatchEngine } from '../dispatch-engine';
import { graphScheduler } from './scheduler';
import { normalizeNodeCompletionEngine, type NodeCompletionMetadata } from './scheduler-types';
import { conversionWarningsFields, publicConversionWarnings } from '../../api/conversion-warnings';
import { isFinalFailure } from '../job-failure';
import { assertSafeCustomHeaders } from '../../security/http-headers';
import { assertPublicOutboundUrl, safeFetch } from '../../security/safe-fetch';
import { maskFailure } from '../../security/server-paths';
import { refusalCodeList } from '../../refusal-codes';
import { graphNodeJobId, nodeOutputKey, sanitizeNodeOutputFilename } from './node-jobs';
import { decodeInlineImportBuffer } from '../../jobs/inline-import';
import { openUrlNodeSecrets } from './sealed-nodes';
import { exportToCustomerStorage, importFromCustomerStorage } from './node-storage-io';
import { STORAGE_EXPORT_OPERATIONS, STORAGE_IMPORT_OPERATIONS } from '../../jobs/graph-operations';
import {
  assertSandboxBufferAllowed,
  enforceSandboxImportOutputs,
  enforceSandboxNodeInputs,
} from '../../api-keys/sandbox-hashes';
import { mapWithConcurrency } from '../../conversions/ocr-page-batch';
import {
  extractTarArchive,
  extractZipArchive,
  extractRarArchive,
  applyPdfWatermark,
  protectPdf,
  unlockPdf,
  splitPdfPages,
  extractPdfPages,
  deletePdfPages,
  reorderPdfPages,
  rotatePdfPages,
  signPdf,
  redactPdf,
  pickPdfOpOptions,
} from '../../conversions';
import type { PdfAccess } from '../../conversions/pdf-access';
import {
  type ArchiveExtractionLimits,
  exceedsArchiveRatio,
} from '../../conversions/archive-extraction-safety';
import { isWrapperSource, unpackWrapperSource } from '../../conversions/archive-wrapper-sources';
import { decompressZstdNative } from '../../conversions/zstd-native';
import { openPasswordOption } from '../option-secrets';
import { OPTIMIZERS, getOptimizer, type OptimizerRegistry } from '../../conversions/optimizers';
import {
  ARCHIVE_SECURITY_LIMITS,
  decompressXz,
  extract7zArchiveAsync,
  gunzipStreamingWithLimits,
} from '../../conversions/archive';
import { streamZipArchiveEntries } from '../../conversions/archive-common';
import {
  ConversionFailedError,
  type ConversionOptions,
  DecompressionLimitError,
  GraphExportError,
  InvalidPageRangeError,
  JobTimeoutError,
  MediaPackagingOptions,
  PdfPasswordListError,
  UnknownArtifactFormatError,
  WorkerOutputMissingError,
} from '../../types';
import { readMetadata } from '../../jobs/metadata/read';
import { writeMetadata } from '../../jobs/metadata/write';
import { MetadataFieldError } from '../../jobs/metadata/errors';
import {
  MEDIA_PACKAGE_OUTPUT_FORMAT,
  PDF_SPLIT_OUTPUT_FORMAT,
  THUMBNAIL_FORMATS,
  graphNodeCharge,
  type GraphNodeProduct,
  requestedTargetFormat,
} from '../../jobs/graph-operations';
import {
  NODE_INTERMEDIATE_TTL_MS,
  bundleMultipleExportArtifacts,
  loadBoundedArchiveExtractSource,
  lookupRegistryMimeTypeOfFilename,
  registryMimeType,
  resolveNodeFilename,
  runArchiveCreateNode,
  runMergeNode,
  runWatermarkNode,
  type NodeOpRuntime,
} from './node-executor-ops';
import { importUrlWithinBudget } from './node-url-import';
import { thumbnailPlan } from './thumbnail-node';
import { captureWebsite } from '../../capture/website-capture';
import { holdUnitsForInputs } from './node-reservation';
import type { ExportInternalNode, ExportUrlNode, GraphNode } from './types';
import { saveRetainedResult, saveRetainedResultFromStored, saveStoredObjectFromFile } from '../../storage/retention-service';
import { heldGraphInput } from './input-cleanup';
import { deadlineBoundEngine, jobDeadlineAt } from '../job-deadline';
import { JOB_DEADLINE_AT, remainingJobMs, stripEngineControls } from '../../conversions/job-time';

const INTERMEDIATE_TTL_MS = NODE_INTERMEDIATE_TTL_MS;
const INTERMEDIATE_PDF_CONCURRENCY = 4;

/** A node without any output artifact has no bytes to describe: the generic binary type with size 0. */
const NO_OUTPUT_MIME_TYPE = 'application/octet-stream';

/** The registry MIME type of a stored artifact, from its file extension; an unregistered extension fails closed. */
function registryMimeTypeOfFilename(filename: string): string {
  const mimeType = lookupRegistryMimeTypeOfFilename(filename);
  if (mimeType === undefined) {
    throw new UnknownArtifactFormatError(filename);
  }
  return mimeType;
}

/**
 * An extracted entry is the archive's own content, not a conversion output: an entry whose name has no
 * registered format (`LICENSE`, `.gitignore`) is opaque binary data (RFC 2046, section 4.5.1), not an error.
 */
const OPAQUE_ENTRY_MIME_TYPE = 'application/octet-stream';

function archiveEntryMimeType(entryName: string): string {
  return lookupRegistryMimeTypeOfFilename(entryName) ?? OPAQUE_ENTRY_MIME_TYPE;
}

/**
 * What a completed node reports about its primary output: the registry MIME type of its format and the exact
 * byte size of the stored object. An output that is not in storage is a server fault, never a size of 0.
 */
async function describePrimaryOutput(
  storage: IStorageBackend,
  key: string,
  isArchiveEntry: boolean,
  inputFormatOverride?: string
): Promise<{ mimeType: string; size: number }> {
  let meta: { filename?: string; size: number } | null | undefined;
  if (typeof storage.stat === 'function') {
    meta = await storage.stat(key);
  } else {
    const stored = await storage.getObject(key);
    meta = stored;
    await stored?.release?.().catch(() => undefined);
  }
  if (!meta) {
    throw new WorkerOutputMissingError(path.basename(key));
  }
  const filename = meta.filename || path.basename(key);
  const mimeType = isArchiveEntry
    ? archiveEntryMimeType(filename)
    : (lookupRegistryMimeTypeOfFilename(filename) ??
        (inputFormatOverride ? registryMimeType(inputFormatOverride) : registryMimeTypeOfFilename(filename)));
  return { mimeType, size: meta.size };
}

async function processIntermediatePdfArtifacts(
  target: { graphId: string; nodeId: string; requestedFilename?: string; attemptToken?: string },
  inputKeys: string[],
  storage: IStorageBackend,
  attemptSignal: AbortSignal,
  transformFn: (buf: Buffer) => Promise<Buffer>
): Promise<string[]> {
  return mapWithConcurrency(inputKeys, INTERMEDIATE_PDF_CONCURRENCY, async (inputKey, index) => {
    attemptSignal.throwIfAborted();
    const stored = await storage.getObject(inputKey);
    if (!stored) {
      throw new Error(`Input artifact "${inputKey}" not found in storage`);
    }
    const transformedBuf = await transformFn(stored.buffer);
    const outName = resolveNodeFilename(
      target.requestedFilename,
      stored.filename || path.basename(inputKey),
      'pdf',
      index,
      inputKeys.length
    );
    return saveIntermediateNodeOutput(
      storage,
      { graphId: target.graphId, nodeId: target.nodeId, index, attemptToken: target.attemptToken },
      {
        buffer: transformedBuf,
        mimeType: registryMimeType('pdf'),
        filename: outName,
        fallbackFilename: 'output.pdf',
      }
    );
  });
}

/** A PDF node's result when it is not the input's document under the input's name (a split returns a ZIP). */
interface PdfNodeOutput {
  buffer: Buffer;
  filename: string;
  formatId: string;
}

async function saveIntermediateNodeOutput(
  storage: IStorageBackend,
  location: { graphId: string; nodeId: string; index: number; attemptToken?: string },
  artifact: { buffer: Buffer; mimeType: string; filename: string; fallbackFilename: string }
): Promise<string> {
  const safeName = sanitizeNodeOutputFilename(artifact.filename, artifact.fallbackFilename);
  const outKey = nodeOutputKey('intermediate', location.graphId, location.nodeId, location.index, safeName, location.attemptToken);
  await storage.saveObject(outKey, artifact.buffer, artifact.mimeType, safeName, INTERMEDIATE_TTL_MS);
  return outKey;
}

/** What a node reads and runs with: its place in the graph, the artifacts it takes, the storage and the engine. */
interface NodeContext {
  graphId: string;
  nodeId: string;
  inputArtifacts: string[];
  storage: IStorageBackend;
  engine: ConversionEnginePort;
  attemptSignal: AbortSignal;
  attemptToken?: string;
  fileDurations?: number[];
  warnings: string[];
}

function resolveNodeInputPayload(stored: StoredObject, engineName: string): Buffer | VfsPayload {
  const streamsFromDisk = Boolean(stored.filePath && fs.existsSync(stored.filePath));
  if ((engineName === 'ts-engine' || !streamsFromDisk) && stored.size > getMaxInMemoryBytes()) {
    throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: getMaxInMemoryBytes() });
  }
  return streamsFromDisk ? { inputPath: stored.filePath! } : stored.buffer;
}

function discardEngineOutputFile(filePath: string | undefined, keptPath?: string): void {
  if (!filePath || filePath === keptPath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup of temporary engine output.
  }
}

async function saveIntermediateEngineOutput(
  storage: IStorageBackend,
  location: { graphId: string; nodeId: string; index: number; attemptToken?: string },
  convRes: EngineResult,
  spec: { mimeTypeOverride?: string; outputFilenameOverride?: string; fallbackFilename: string },
  signal: AbortSignal
): Promise<string> {
  const mimeType = spec.mimeTypeOverride ?? convRes.mimeType;
  const safeName = sanitizeNodeOutputFilename(spec.outputFilenameOverride ?? convRes.filename, spec.fallbackFilename);
  const outKey = nodeOutputKey('intermediate', location.graphId, location.nodeId, location.index, safeName, location.attemptToken);
  let keptPath: string | undefined;
  try {
    if (convRes.filePath && fs.existsSync(convRes.filePath) && typeof storage.saveObjectFromFile === 'function') {
      const written = await storage.saveObjectFromFile(outKey, convRes.filePath, mimeType, safeName, INTERMEDIATE_TTL_MS, signal);
      if (signal.aborted) {
        await storage.deleteObjectIfUnchanged?.(outKey, written);
        signal.throwIfAborted();
      }
      keptPath = written.filePath;
    } else {
      signal.throwIfAborted();
      await storage.saveObject(outKey, convRes.buffer, mimeType, safeName, INTERMEDIATE_TTL_MS);
    }
  } finally {
    discardEngineOutputFile(convRes.filePath, keptPath);
  }
  return outKey;
}

async function convertGraphNodeInputs(
  context: NodeContext,
  spec: {
    targetFormat: string;
    options: Parameters<ConversionEnginePort['convert']>[3];
    fallbackFilename: string;
    defaultOutputFilename?: string;
    outputFilenameOverride?: string;
    inputFormatOverride?: string;
    mimeTypeOverride?: string;
    /** Turns an input into the payload and options the conversion reads, as the input's own format says (a video into the picture of its frame). */
    prepare?: (input: { payload: Buffer | VfsPayload; srcExt: string; name: string }) => Promise<{
      payload: Buffer | VfsPayload;
      srcExt: string;
      options: Parameters<ConversionEnginePort['convert']>[3];
      tempFilePaths?: string[];
    }>;
  }
): Promise<string[]> {
  const keys: string[] = [];
  for (const [index, inputKey] of context.inputArtifacts.entries()) {
    context.attemptSignal.throwIfAborted();
    const stored = await context.storage.getObject(inputKey);
    if (!stored) {
      throw new Error(`Input artifact "${inputKey}" not found in storage`);
    }
    let tempFilePaths: string[] | undefined;
    let convRes: EngineResult | undefined;
    let saved = false;
    try {
      const srcExt = artifactExtension(stored.filename, inputKey, spec.inputFormatOverride);
      const safeInputName = sanitizeNodeOutputFilename(stored.filename || path.basename(inputKey), `input.${srcExt}`);
      const payload = resolveNodeInputPayload(stored, context.engine.name);
      const source = spec.prepare
        ? await spec.prepare({ payload, srcExt, name: safeInputName })
        : { payload, srcExt, options: { ...spec.options, signal: context.attemptSignal } };
      tempFilePaths = source.tempFilePaths;
      const fileStart = Date.now();
      convRes = await context.engine.convert(source.payload, source.srcExt, spec.targetFormat, source.options, safeInputName);
      context.fileDurations?.push(Date.now() - fileStart);
      const resolvedFilename = spec.outputFilenameOverride
        ? resolveNodeFilename(
            spec.outputFilenameOverride,
            spec.defaultOutputFilename ?? convRes.filename,
            spec.targetFormat,
            index,
            context.inputArtifacts.length
          )
        : spec.defaultOutputFilename;
      keys.push(
        await saveIntermediateEngineOutput(
          context.storage,
          { graphId: context.graphId, nodeId: context.nodeId, index, attemptToken: context.attemptToken },
          convRes,
          { ...spec, ...(resolvedFilename ? { outputFilenameOverride: resolvedFilename } : {}) },
          context.attemptSignal
        )
      );
      saved = true;
    } finally {
      if (!saved) {
        discardEngineOutputFile(convRes?.filePath, stored.filePath);
      }
      if (tempFilePaths) {
        for (const tempPath of tempFilePaths) {
          discardEngineOutputFile(tempPath, stored.filePath);
        }
      }
      await stored.release?.().catch(() => undefined);
    }
  }
  return keys;
}

function assertHasInputs(context: NodeContext, op: string): void {
  if (context.inputArtifacts.length === 0) {
    throw new Error(`Node "${context.nodeId}" (${op}) has no input artifacts from upstream`);
  }
}

async function requireStoredInput(storage: IStorageBackend, inputKey: string): Promise<{ buffer: Buffer; filename?: string }> {
  const stored = await storage.getObject(inputKey);
  if (!stored) {
    throw new Error(`Input artifact "${inputKey}" not found in storage`);
  }
  return stored;
}

/** A thumbnail node: one picture of each input, as `thumbnailPlan` says. */
async function runThumbnailNode(
  context: NodeContext,
  node: { options?: ConversionOptions; targetFormat?: unknown; filename?: string; inputFormat?: string }
): Promise<string[]> {
  assertHasInputs(context, 'thumbnail');
  const targetFormat = requireTargetFormat(node, context.nodeId);
  if (!THUMBNAIL_FORMATS.has(targetFormat)) {
    throw new ConversionFailedError(`Thumbnail node "${context.nodeId}" cannot produce "${targetFormat}"`);
  }
  const plan = thumbnailPlan(node.options?.thumbnail, context.engine, context.attemptSignal);
  return convertGraphNodeInputs(context, {
    targetFormat,
    options: {},
    prepare: async (input) => {
      const source = await plan.prepare(input);
      return { ...source, options: { ...(node.options || {}), thumbnail: undefined, ...source.options, signal: context.attemptSignal } };
    },
    outputFilenameOverride: node.filename,
    defaultOutputFilename: `thumbnail.${targetFormat}`,
    inputFormatOverride: node.inputFormat,
    fallbackFilename: `thumbnail.${targetFormat}`,
  });
}

/** A capture.website node: the page of its (sealed) url drawn as the target format. */
async function runCaptureNode(context: NodeContext, node: GraphNode & { op: 'capture.website' }): Promise<string[]> {
  const { url } = openUrlNodeSecrets(node, graphNodeJobId(context.graphId, context.nodeId));
  const { timeoutMs, ...capture } = node.options?.capture ?? {};
  const result = await captureWebsite({ url, format: node.targetFormat, options: capture, timeoutMs, signal: context.attemptSignal });
  context.warnings.push(...result.warnings);
  const outFilename = resolveNodeFilename(node.filename, result.filename, node.targetFormat);
  return [
    await saveIntermediateNodeOutput(
      context.storage,
      { graphId: context.graphId, nodeId: context.nodeId, index: 0, attemptToken: context.attemptToken },
      { buffer: result.buffer, mimeType: result.mimeType, filename: outFilename, fallbackFilename: `capture.${node.targetFormat}` }
    ),
  ];
}


/** A metadata node: the report of its first input, as `metadata.json` (or sanitized `node.filename`). */
async function runMetadataNode(context: NodeContext, node: { filename?: string }): Promise<string[]> {
  assertHasInputs(context, 'metadata');
  const inputKey = context.inputArtifacts[0];
  const stored = await requireStoredInput(context.storage, inputKey);
  const report = await readMetadata(stored.buffer, stored.filename || path.basename(inputKey), context.attemptSignal);
  const outFilename = resolveNodeFilename(node.filename, 'metadata.json', 'json');
  const outKey = nodeOutputKey('intermediate', context.graphId, context.nodeId, 0, outFilename, context.attemptToken);
  await context.storage.saveObject(outKey, Buffer.from(JSON.stringify(report, null, 2), 'utf-8'), registryMimeType('json'), outFilename, INTERMEDIATE_TTL_MS);
  return [outKey];
}

/** A metadata.write node: each input with `options.metadata.set` written into it, under the name it had (or `node.filename`). */
async function runMetadataWriteNode(context: NodeContext, node: { options?: ConversionOptions; filename?: string }): Promise<string[]> {
  assertHasInputs(context, 'metadata.write');
  const edits = node.options?.metadata?.set;
  if (edits === undefined) throw new MetadataFieldError(`Node "${context.nodeId}" (metadata.write) needs "options.metadata.set".`);
  const keys: string[] = [];
  for (const [index, inputKey] of context.inputArtifacts.entries()) {
    context.attemptSignal.throwIfAborted();
    const stored = await requireStoredInput(context.storage, inputKey);
    const written = await writeMetadata(stored.buffer, stored.filename || path.basename(inputKey), edits, pdfAccessOf(node.options, context.attemptSignal));
    const fallbackExt = path.posix.extname(written.filename).replace(/^\./, '').toLowerCase() || undefined;
    const outFilename = resolveNodeFilename(node.filename, written.filename, fallbackExt, index, context.inputArtifacts.length);
    keys.push(
      await saveIntermediateNodeOutput(
        context.storage,
        { graphId: context.graphId, nodeId: context.nodeId, index, attemptToken: context.attemptToken },
        { buffer: written.buffer, mimeType: written.mimeType, filename: outFilename, fallbackFilename: 'metadata-written' }
      )
    );
  }
  return keys;
}

async function runPdfSignNode(
  context: NodeContext,
  node: { options?: ConversionOptions; filename?: string },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>
): Promise<string[]> {
  assertHasInputs(context, 'pdf.sign');
  const signOpts = pickPdfOpOptions(node.options, 'sign') as NonNullable<ConversionOptions['sign']>;
  const processedKeys = await processIntermediatePdfArtifacts(
    { graphId: context.graphId, nodeId: context.nodeId, requestedFilename: node.filename, attemptToken: context.attemptToken },
    context.inputArtifacts,
    context.storage,
    context.attemptSignal,
    (buf) => signPdf(buf, signOpts, pdfAccessOf(node.options, context.attemptSignal), { signal: context.attemptSignal })
  );
  await job.log(`Node "${context.nodeId}" signed ${context.inputArtifacts.length} artifact(s)`);
  return processedKeys;
}

async function runPdfRedactNode(
  context: NodeContext,
  node: { options?: ConversionOptions; filename?: string },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>
): Promise<string[]> {
  assertHasInputs(context, 'pdf.redact');
  const redactOpts = pickPdfOpOptions(node.options, 'redact') as NonNullable<ConversionOptions['redact']>;
  const processedKeys = await processIntermediatePdfArtifacts(
    { graphId: context.graphId, nodeId: context.nodeId, requestedFilename: node.filename, attemptToken: context.attemptToken },
    context.inputArtifacts,
    context.storage,
    context.attemptSignal,
    (buf) => redactPdf(buf, redactOpts, pdfAccessOf(node.options, context.attemptSignal), { signal: context.attemptSignal })
  );
  await job.log(`Node "${context.nodeId}" redacted ${context.inputArtifacts.length} artifact(s)`);
  return processedKeys;
}

type NodeRunner = (context: NodeContext, node: GraphNode, job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>) => Promise<string[]>;

/** The nodes that run in a function of their own: each takes the context of the node, the node and its job, and answers the keys of the files it made. */
const NODE_RUNNERS: Readonly<Record<string, NodeRunner>> = {
  thumbnail: runThumbnailNode as NodeRunner,
  metadata: runMetadataNode as NodeRunner,
  'metadata.write': runMetadataWriteNode as NodeRunner,
  'capture.website': runCaptureNode as NodeRunner,
  'pdf.sign': runPdfSignNode as NodeRunner,
  'pdf.redact': runPdfRedactNode as NodeRunner,
};

/** Like processIntermediatePdfArtifacts for a node that names its own output file. */
async function processIntermediatePdfParts(
  target: { graphId: string; nodeId: string; attemptToken?: string },
  inputKeys: string[],
  storage: IStorageBackend,
  attemptSignal: AbortSignal,
  transformFn: (buf: Buffer, inputFilename: string) => Promise<PdfNodeOutput>
): Promise<string[]> {
  return mapWithConcurrency(inputKeys, INTERMEDIATE_PDF_CONCURRENCY, async (inputKey, index) => {
    attemptSignal.throwIfAborted();
    const stored = await storage.getObject(inputKey);
    if (!stored) {
      throw new Error(`Input artifact "${inputKey}" not found in storage`);
    }
    const safeInputName = sanitizeNodeOutputFilename(stored.filename || path.basename(inputKey), 'document.pdf');
    const output = await transformFn(stored.buffer, safeInputName);
    return saveIntermediateNodeOutput(
      storage,
      { graphId: target.graphId, nodeId: target.nodeId, index, attemptToken: target.attemptToken },
      {
        buffer: output.buffer,
        mimeType: registryMimeType(output.formatId),
        filename: output.filename,
        fallbackFilename: `output.${output.formatId}`,
      }
    );
  });
}

/** The `pages` a page-selecting PDF node needs; a node without them has nothing to select. */
function requiredPagesOption(options: { pages?: unknown } | undefined, nodeId: string, op: string): string {
  if (typeof options?.pages !== 'string' || options.pages.trim() === '') {
    throw new InvalidPageRangeError(`Node "${nodeId}" (${op}) needs "options.pages", for example "1-3,5".`);
  }
  return options.pages;
}

/** Packaging format of a media.package node that names none. */
const DEFAULT_PACKAGING_FORMAT = 'hls';

const COMPOUND_ARCHIVE_EXTENSIONS = ['.tar.gz', '.tar.bz2', '.tar.xz', '.tar.zst', '.tar.bz', '.tar.7z', '.tar.lzo'] as const;

/** Extension of a stored artifact; artifacts without one cannot be routed to a converter unless `overrideFormat` is given. */
function artifactExtension(filename: string | undefined, key: string, overrideFormat?: string): string {
  if (overrideFormat && overrideFormat.trim()) {
    return overrideFormat.trim().replace(/^\./, '').toLowerCase();
  }
  const candidate = (filename || key).toLowerCase();
  for (const compound of COMPOUND_ARCHIVE_EXTENSIONS) {
    if (candidate.endsWith(compound)) {
      return compound.slice(1);
    }
  }
  const ext = path.extname(candidate).replace(/^\./, '');
  if (!ext) {
    throw new ConversionFailedError(`Artifact "${key}" has no file extension, so its format is unknown`);
  }
  return ext;
}

/** The node's requested output format. Validation guarantees one; a missing value is a defect. */
function requireTargetFormat(node: { op?: string; targetFormat?: unknown; options?: unknown }, nodeId: string): string {
  const options =
    node.options !== null && typeof node.options === 'object'
      ? (node.options as { thumbnail?: { format?: unknown } })
      : undefined;
  const target = requestedTargetFormat({ targetFormat: node.targetFormat, options });
  if (!target) {
    throw new ConversionFailedError(`Node "${nodeId}" (${node.op}) has no targetFormat`);
  }
  return target;
}

/**
 * The password of each merged artifact. `options.passwords` lists one entry per input node of the merge, in the order
 * of `input`; every artifact an input node produced takes that node's entry.
 *
 * @throws PdfPasswordListError (422) when the list does not have one entry per input node, or an artifact belongs to none.
 */
async function mergePasswordsFor(
  graphId: string,
  node: { input?: string | string[]; options?: { passwords?: unknown } },
  artifacts: string[]
): Promise<Array<string | null> | undefined> {
  const passwords = node.options?.passwords;
  if (passwords === undefined) return undefined;
  let inputs: string[] = [];
  if (Array.isArray(node.input)) inputs = node.input;
  else if (node.input) inputs = [node.input];
  if (!Array.isArray(passwords) || passwords.length !== inputs.length) {
    throw new PdfPasswordListError(
      `The merge node lists ${Array.isArray(passwords) ? passwords.length : 'no list of'} passwords for ${inputs.length} input node(s); give one entry per input, in input order, with null for an input that has none.`
    );
  }
  const produced = await Promise.all(inputs.map((inputId) => graphScheduler.getNodeOutputs(graphId, inputId)));
  const ownerByKey = new Map<string, number>();
  for (let i = 0; i < produced.length; i++) {
    for (const outputKey of produced[i]) {
      if (!ownerByKey.has(outputKey)) {
        ownerByKey.set(outputKey, i);
      }
    }
  }
  return artifacts.map((key) => {
    const owner = ownerByKey.get(key);
    if (owner === undefined) throw new PdfPasswordListError('A merged PDF is not an output of any input node, so its password cannot be matched.');
    return passwords[owner] as string | null;
  });
}

/** The password and the rights confirmation a PDF node's options carry. */
function pdfAccessOf(options: { password?: string; confirmEditRights?: boolean } | undefined, signal: AbortSignal): PdfAccess {
  return { password: options?.password, confirmEditRights: options?.confirmEditRights, signal };
}

/** An engine that keeps what each conversion of the node returned, so the node can name the engine it ran on. */
function recordingConversions(engine: ConversionEnginePort): ConversionEnginePort & { conversions: EngineResult[] } {
  const conversions: EngineResult[] = [];
  return {
    name: engine.name,
    conversions,
    convert: async (...args) => {
      const result = await engine.convert(...args);
      conversions.push(result);
      return result;
    },
  };
}

/**
 * What a node's result adds to the common fields: the engine and version the node ran on, when every conversion of it ran on the same (a node
 * over inputs of different formats can use several, and then names none), what its optimisers did, and what its conversions left out.
 */
function nodeResultExtras(
  conversions: readonly EngineResult[],
  optimizations: NonNullable<ConversionJobResult['optimizations']>,
  extraWarnings: readonly string[] = []
): Pick<ConversionJobResult, 'engine' | 'engineVersion' | 'optimizations' | 'warnings'> {
  const first = normalizeNodeCompletionEngine(conversions[0]);
  const uniform =
    first !== undefined &&
    conversions.every((c) => {
      const normalized = normalizeNodeCompletionEngine(c);
      return normalized?.engine === first.engine && normalized?.engineVersion === first.engineVersion;
    });
  const warnings = publicConversionWarnings([
    ...conversions.flatMap((conversion) => conversionWarningsFields(conversion).warnings ?? []),
    ...extraWarnings,
  ]);
  return {
    ...(uniform ? first : {}),
    ...(optimizations.length > 0 ? { optimizations } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function finishNodeCompletion(params: {
  graphId: string;
  nodeId: string;
  jobId: string;
  outputs: string[];
  primaryKey: string;
  primaryOutput: { mimeType: string; size: number };
  durationMs: number;
  actualUnits: number;
  extras: Pick<ConversionJobResult, 'engine' | 'engineVersion' | 'optimizations' | 'warnings'>;
}): Promise<ConversionJobResult> {
  const metadata: NodeCompletionMetadata = {
    ...(params.extras.engine
      ? { engine: params.extras.engine, ...(params.extras.engineVersion ? { engineVersion: params.extras.engineVersion } : {}) }
      : {}),
    ...(params.extras.warnings && params.extras.warnings.length > 0 ? { warnings: params.extras.warnings } : {}),
  };
  const metadataArgs = Object.keys(metadata).length > 0 ? [metadata] : [];
  await graphScheduler.onNodeCompleted(params.graphId, params.nodeId, params.outputs, params.actualUnits, ...metadataArgs);
  return {
    jobId: params.jobId,
    status: 'completed',
    resultKey: params.primaryKey,
    downloadUrl: params.primaryKey ? `/api/storage/file/${encodeURIComponent(params.primaryKey)}` : '',
    filename: path.basename(params.primaryKey),
    mimeType: params.primaryOutput.mimeType,
    size: params.primaryOutput.size,
    durationMs: params.durationMs,
    ...params.extras,
  };
}

/**
 * The node a job carries, ready to run. Its options come from the request body, so they cannot carry the signal, a
 * timeout or a deadline into an engine; passwords sealed for the queue are opened here, in memory, and never stored back.
 */
function openedNode(submitted: GraphNode, jobId: string): GraphNode {
  if (!('options' in submitted) || !submitted.options) return submitted;
  return { ...submitted, options: openPasswordOption(stripEngineControls(submitted.options), jobId) } as GraphNode;
}

/**
 * A node that completed and then lost the queueing of its ready children (the store took the completion, the next call threw, so the
 * job failed and was delivered again) leaves them waiting with no job. The delivery finds the node completed and runs nothing, so it
 * queues them here; the queue keeps one job per node id, so a delivery that follows a complete queueing adds none. A graph that
 * has ended queues nothing. A node job that cannot be stored fails this delivery, which the queue delivers again.
 */
async function queueReadyNodesOfCompletedNode(graphId: string, nodeId: string): Promise<void> {
  const state = await graphScheduler.getGraphState(graphId);
  if (state?.status === 'running' && state.nodes[nodeId]?.status === 'completed') await graphScheduler.queueReadyNodes(graphId);
}

/**
 * Runs the job of a graph node unless the scheduler says the node may not run: a job whose graph has ended or whose node has ended
 * (its cancel never reached the queue, the process that would have sent it died, or it was delivered again after the node
 * completed) does nothing. No input is read, no unit held and no output written for a graph nobody waits for. The answer is the
 * store's, so it holds in a process that did not cancel the job and after one that crashed. Otherwise the node is active in the
 * scheduler, and a retry of the job finds it so. The queue's processor calls this and not `processGraphNodeJob`, which runs the
 * node without asking.
 */
export async function processGraphNodeJobIfAlive(
  job: Job<ConversionJobData, ConversionJobResult>,
  engine?: ConversionEnginePort,
  storage?: IStorageBackend
): Promise<ConversionJobResult> {
  const { graphId, graphNodeId: nodeId } = job.data;
  if (!(await graphScheduler.onNodeStarted(graphId!, nodeId!))) {
    await queueReadyNodesOfCompletedNode(graphId!, nodeId!);
    await job.log(`Graph node "${nodeId}" of graph ${graphId} was not run: the graph or the node has already ended`);
    return { jobId: job.id, status: 'completed', resultKey: '', downloadUrl: '', filename: '', mimeType: '', size: 0, durationMs: 0 };
  }
  return processGraphNodeJob(job, engine, storage);
}

/**
 * The credits a node charges when it ends: a `convert` node charges the cost of the class of each input's conversion (the format of
 * that input and its target) and its own minutes beyond the first; every other operation one credit for each output, as the rule of
 * its operation says (docs/policy-decisions.md, entry 285).
 */
async function nodeCharge(
  node: { op?: string; targetFormat?: string; inputFormat?: string },
  inputArtifacts: readonly string[],
  product: GraphNodeProduct,
  processingMs: number,
  storage?: IStorageBackend,
  perFileDurations?: readonly number[]
): Promise<number> {
  let inputClassCredits: number[] = [];
  if (node.op === 'convert') {
    inputClassCredits = await Promise.all(
      inputArtifacts.map(async (key) => {
        let filename: string | undefined;
        if (storage) {
          try {
            if (typeof storage.stat === 'function') {
              filename = (await storage.stat(key))?.filename;
            } else {
              const stored = await storage.getObject(key);
              filename = stored?.filename;
              await stored?.release?.().catch(() => undefined);
            }
          } catch {
            filename = undefined;
          }
        }
        const ext = artifactExtension(filename, key, node.inputFormat);
        return baseCredits(ext, node.targetFormat ?? '');
      })
    );
  }
  const durations = perFileDurations && perFileDurations.length > 0 ? perFileDurations : [processingMs];
  const surcharge = product.outputs > 0 ? durations.reduce((sum, ms) => sum + minuteSurcharge(ms), 0) : 0;
  return graphNodeCharge(node.op, product, { inputClassCredits, processingMs: 0 }) + surcharge;
}

async function runOptimizeNode(
  context: NodeContext,
  node: GraphNode & { op: 'optimize' },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log' | 'opts'>,
  optimizers: OptimizerRegistry
): Promise<{ outputKeys: string[]; optimizations: NonNullable<ConversionJobResult['optimizations']> }> {
  const outputKeys: string[] = [];
  const optimizations: NonNullable<ConversionJobResult['optimizations']> = [];
  const deadlineAt = jobDeadlineAt({ signal: context.attemptSignal, opts: job.opts });
  for (const [index, inputKey] of context.inputArtifacts.entries()) {
    context.attemptSignal.throwIfAborted();
    const stored = await context.storage.getObject(inputKey);
    if (!stored) {
      throw new Error(`Input artifact "${inputKey}" not found in storage`);
    }
    try {
      if (stored.size > getMaxInMemoryBytes()) {
        throw new PayloadTooLargeForMemoryError(undefined, { size: stored.size, limit: getMaxInMemoryBytes() });
      }
      const inputBuffer = stored.buffer;
      const srcExt = artifactExtension(stored.filename, inputKey, node.inputFormat);
      const optimizer = getOptimizer(srcExt, optimizers);
      const optRes = await raceAbort(
        optimizer(inputBuffer, node.options || {}, {
          signal: context.attemptSignal,
          remainingMs: remainingJobMs({ [JOB_DEADLINE_AT]: deadlineAt }),
        }),
        context.attemptSignal
      ); // NOSONAR S9382 sequential: one artifact in memory at a time
      // An output that is not smaller is not an optimisation: the input is kept and said to be unchanged,
      // unless an explicit structural transform (such as `flatten_signatures`) modified the output.
      const gained = optRes.optimized && optRes.buffer.length < inputBuffer.length;
      const keepModified = !gained && optRes.modified === true;
      const outFilename = resolveNodeFilename(
        node.filename,
        stored.filename || path.basename(inputKey),
        srcExt,
        index,
        context.inputArtifacts.length
      );
      const outKey = nodeOutputKey('intermediate', context.graphId, context.nodeId, index, outFilename, context.attemptToken);
      if (gained || keepModified) {
        await context.storage.saveObject(outKey, optRes.buffer, stored.mimeType, outFilename, INTERMEDIATE_TTL_MS);
      } else if (stored.filePath && fs.existsSync(stored.filePath) && typeof context.storage.saveObjectFromFile === 'function') {
        await saveStoredObjectFromFile(
          context.storage,
          { sourceFilePath: stored.filePath, targetKey: outKey, mimeType: stored.mimeType, filename: outFilename, ttlMs: INTERMEDIATE_TTL_MS },
          context.attemptSignal
        );
      } else {
        await context.storage.saveObject(outKey, inputBuffer, stored.mimeType, outFilename, INTERMEDIATE_TTL_MS);
      }
      outputKeys.push(outKey);
      optimizations.push({ key: outKey, optimized: gained, inputBytes: inputBuffer.length, outputBytes: optRes.buffer.length });
      await job.log(
        gained
          ? `Node "${context.nodeId}" optimized "${outFilename}" from ${inputBuffer.length} to ${optRes.buffer.length} bytes`
          : `Node "${context.nodeId}" kept "${outFilename}" unchanged: the optimiser produced ${optRes.buffer.length} bytes from ${inputBuffer.length} and did not make it smaller`
      );
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }
  return { outputKeys, optimizations };
}

export interface ProcessGraphNodeRuntimeOptions {
  skipScheduler?: boolean;
  collector?: string[];
  reservationId?: string;
}

async function runInlineImportNode(
  storage: IStorageBackend,
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log' | '_attemptToken'> & { data: ConversionJobData },
  params: { graphId: string; nodeId: string; op: 'import.base64' | 'import.raw'; file: unknown; filename?: string }
): Promise<string[]> {
  const buffer = decodeInlineImportBuffer(params.nodeId, params.op, params.file);
  if (job.data.sandbox) {
    await assertSandboxBufferAllowed(job.data.userId, buffer);
  }
  const safeFilename = sanitizeNodeOutputFilename(params.filename || '', 'input.bin');
  const outKey = nodeOutputKey('intermediate', params.graphId, params.nodeId, 0, safeFilename, job._attemptToken);
  const mimeType = lookupRegistryMimeTypeOfFilename(safeFilename) ?? NO_OUTPUT_MIME_TYPE;
  await storage.saveObject(outKey, buffer, mimeType, safeFilename, INTERMEDIATE_TTL_MS);
  await job.log(
    `Node "${params.nodeId}" imported inline ${params.op === 'import.base64' ? 'base64' : 'raw'} payload (${buffer.length} bytes): ${outKey}`
  );
  return [outKey];
}

type PdfWatermarkOpts = Parameters<typeof applyPdfWatermark>[1];
type PdfProtectOpts = Parameters<typeof protectPdf>[1];

async function runPdfPostprocessNode(
  context: NodeContext,
  node: GraphNode,
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>
): Promise<string[] | null> {
  const { graphId, nodeId, inputArtifacts, storage, attemptSignal, attemptToken } = context;
  switch (node.op) {
    case 'pdf.watermark': {
      assertHasInputs(context, node.op);
      const watermarkOpts = (node.options?.watermark || node.options || {}) as PdfWatermarkOpts;
      const keys = await processIntermediatePdfArtifacts(
        { graphId, nodeId, requestedFilename: node.filename, attemptToken },
        inputArtifacts,
        storage,
        attemptSignal,
        (buf) => applyPdfWatermark(buf, watermarkOpts, pdfAccessOf(node.options, attemptSignal))
      );
      await job.log(`Node "${nodeId}" applied PDF watermark to ${inputArtifacts.length} artifact(s)`);
      return keys;
    }
    case 'pdf.protect': {
      assertHasInputs(context, node.op);
      const protectOpts = (node.options?.protect || node.options || {}) as PdfProtectOpts;
      const keys = await processIntermediatePdfArtifacts(
        { graphId, nodeId, requestedFilename: node.filename, attemptToken },
        inputArtifacts,
        storage,
        attemptSignal,
        (buf) => protectPdf(buf, protectOpts, pdfAccessOf(node.options, attemptSignal))
      );
      await job.log(`Node "${nodeId}" applied protection to ${inputArtifacts.length} artifact(s)`);
      return keys;
    }
    case 'pdf.unlock': {
      assertHasInputs(context, node.op);
      const keys = await processIntermediatePdfArtifacts(
        { graphId, nodeId, requestedFilename: node.filename, attemptToken },
        inputArtifacts,
        storage,
        attemptSignal,
        (buf) => unlockPdf(buf, pdfAccessOf(node.options, attemptSignal))
      );
      await job.log(`Node "${nodeId}" unlocked ${inputArtifacts.length} artifact(s)`);
      return keys;
    }
    case 'pdf.split-pages': {
      assertHasInputs(context, node.op);
      const keys = await processIntermediatePdfParts({ graphId, nodeId, attemptToken }, inputArtifacts, storage, attemptSignal, async (buf, inputFilename) => {
        const baseName = path.basename(inputFilename, path.extname(inputFilename));
        return {
          buffer: await splitPdfPages(buf, node.options?.split, pdfAccessOf(node.options, attemptSignal), baseName),
          filename: resolveNodeFilename(node.filename, `${baseName}-split.${PDF_SPLIT_OUTPUT_FORMAT}`, PDF_SPLIT_OUTPUT_FORMAT),
          formatId: PDF_SPLIT_OUTPUT_FORMAT,
        };
      });
      await job.log(`Node "${nodeId}" split ${inputArtifacts.length} artifact(s)`);
      return keys;
    }
    case 'pdf.extract-pages':
    case 'pdf.delete-pages':
    case 'pdf.reorder-pages':
    case 'pdf.rotate-pages': {
      assertHasInputs(context, node.op);
      const access = pdfAccessOf(node.options, attemptSignal);
      const options = node.options;
      const edit = (buf: Buffer): Promise<Buffer> => {
        switch (node.op) {
          case 'pdf.extract-pages':
            return extractPdfPages(buf, requiredPagesOption(options, nodeId, node.op), access);
          case 'pdf.delete-pages':
            return deletePdfPages(buf, requiredPagesOption(options, nodeId, node.op), access);
          case 'pdf.reorder-pages':
            return reorderPdfPages(buf, options?.reorder as never, access);
          default:
            return rotatePdfPages(buf, options?.rotate as never, access);
        }
      };
      const keys = await processIntermediatePdfArtifacts(
        { graphId, nodeId, requestedFilename: node.filename, attemptToken },
        inputArtifacts,
        storage,
        attemptSignal,
        edit
      );
      await job.log(`Node "${nodeId}" applied ${node.op} to ${inputArtifacts.length} artifact(s)`);
      return keys;
    }
    default:
      return null;
  }
}

function isPlainZipExtension(ext: string): boolean {
  return (
    !TAR_GZ_EXTS.has(ext) &&
    !isWrapperSource(ext) &&
    !XZ_EXTS.has(ext) &&
    !ZSTD_EXTS.has(ext) &&
    ext !== '7z' &&
    ext !== 'tar.7z' &&
    ext !== 'rar'
  );
}

async function runArchiveExtractNode(
  context: NodeContext,
  node: GraphNode & { op: 'archive.extract' },
  job: Pick<Job<ConversionJobData, ConversionJobResult>, 'log'>
): Promise<string[]> {
  const { graphId, nodeId, inputArtifacts, storage, attemptSignal, attemptToken } = context;
  if (inputArtifacts.length === 0) {
    throw new Error(`archive.extract node "${nodeId}" has no input artifact`);
  }
  const extractLimits: ArchiveExtractionLimits = {
    ...ARCHIVE_SECURITY_LIMITS,
    MAX_UNCOMPRESSED_SIZE: Math.min(ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE, getMaxInMemoryBytes()),
  };
  const extractOpts = archiveExtractOptionsOf(node, attemptSignal);
  const outputKeys: string[] = [];
  const saveExtractedEntry = async (index: number, filename: string, buffer: Buffer): Promise<void> => {
    attemptSignal.throwIfAborted();
    const entryName = sanitizeNodeOutputFilename(filename, `extracted_${index}.bin`);
    const outKey = nodeOutputKey('intermediate', graphId, nodeId, index, entryName, attemptToken);
    await storage.saveObject(outKey, buffer, archiveEntryMimeType(entryName), entryName, INTERMEDIATE_TTL_MS);
    outputKeys.push(outKey);
  };

  try {
    let extracted: { filename: string; buffer: Buffer }[] | null = null;
    {
      const { archiveBuffer, effectiveFilename } = await loadBoundedArchiveExtractSource(inputArtifacts, storage, attemptSignal);
      const extractName = node.inputFormat ? `archive.${node.inputFormat}` : effectiveFilename;
      const ext = artifactExtension(extractName, extractName);
      let streamed = false;
      if (isPlainZipExtension(ext)) {
        let nextIndex = 0;
        streamed = await streamZipArchiveEntries(
          archiveBuffer,
          { ...extractOpts, limits: extractLimits },
          async (entry) => {
            await saveExtractedEntry(nextIndex++, entry.filename, entry.buffer);
          }
        );
      }
      if (!streamed) {
        extracted = await extractGraphArchiveEntries(extractName, archiveBuffer, node.entries, extractLimits, extractOpts);
      }
    }

    if (extracted) {
      for (let index = 0; index < extracted.length; index++) {
        const f = extracted[index];
        await saveExtractedEntry(index, f.filename, f.buffer);
        f.buffer = Buffer.alloc(0);
      }
    }
    await job.log(`Extracted ${outputKeys.length} artifact(s) from archive`);
    return outputKeys;
  } catch (err) {
    if (outputKeys.length > 0 && typeof storage.deleteObject === 'function') {
      await Promise.all(outputKeys.map((key) => Promise.resolve(storage.deleteObject(key)).catch(() => undefined)));
    }
    throw err;
  }
}

async function dispatchGraphNodeOperation(params: {
  node: GraphNode;
  opRuntime: NodeOpRuntime;
  nodeContext: NodeContext;
  job: Job<ConversionJobData, ConversionJobResult>;
  optimizers: OptimizerRegistry;
  optimizations: NonNullable<ConversionJobResult['optimizations']>;
  fileDurations: number[];
}): Promise<string[]> {
  const { node, opRuntime, nodeContext, job, optimizers, optimizations, fileDurations } = params;
  const { graphId, nodeId, inputArtifacts, storage, engine, attemptSignal } = nodeContext;
  const timedContext = { ...nodeContext, fileDurations };

  switch (node.op) {
    case 'import.upload': {
      const keys = [await heldGraphInput(graphId, node.storageKey)];
      await job.log(`Node "${nodeId}" imported uploaded key: ${node.storageKey}`);
      return keys;
    }
    case 'import.url': {
      const { url, headers } = openUrlNodeSecrets(node, graphNodeJobId(graphId, nodeId));
      const keys = [await importUrlWithinBudget(job, storage, url, headers)];
      await job.log(`Node "${nodeId}" imported from URL: ${keys[0]}`);
      return keys;
    }
    case 'import.base64':
    case 'import.raw':
      return runInlineImportNode(storage, job, {
        graphId,
        nodeId,
        op: node.op,
        file: node.file,
        filename: node.filename,
      });
    case 'convert': {
      assertHasInputs(nodeContext, 'convert');
      const keys = await convertGraphNodeInputs(timedContext, {
        targetFormat: node.targetFormat,
        options: node.options || {},
        fallbackFilename: `output.${node.targetFormat}`,
        outputFilenameOverride: node.filename,
        inputFormatOverride: node.inputFormat,
      });
      await job.log(`Node "${nodeId}" converted ${inputArtifacts.length} artifact(s) to ${node.targetFormat}`);
      return keys;
    }
    case 'ocr':
      return convertGraphNodeInputs(timedContext, {
        targetFormat: 'pdf',
        options: { ...(node.options || {}), ocrEnabled: true },
        fallbackFilename: 'ocr.pdf',
        outputFilenameOverride: node.filename,
        inputFormatOverride: node.inputFormat,
      });
    case 'optimize': {
      const result = await runOptimizeNode(nodeContext, node, job, optimizers);
      optimizations.push(...result.optimizations);
      return result.outputKeys;
    }
    case 'media.package': {
      assertHasInputs(nodeContext, 'media.package');
      const packaging: MediaPackagingOptions = node.options?.packaging ?? { format: DEFAULT_PACKAGING_FORMAT };
      const keys = await convertGraphNodeInputs(timedContext, {
        targetFormat: packaging.format,
        options: { ...(node.options || {}), packaging },
        fallbackFilename: `package.${MEDIA_PACKAGE_OUTPUT_FORMAT}`,
        mimeTypeOverride: registryMimeType(MEDIA_PACKAGE_OUTPUT_FORMAT),
      });
      await job.log(`Node "${nodeId}" packaged ${inputArtifacts.length} artifact(s) as ${packaging.format}`);
      return keys;
    }
    case 'watermark':
      return runWatermarkNode(opRuntime, node, job);
    case 'merge':
      return runMergeNode(opRuntime, node);
    case 'archive.create':
      return runArchiveCreateNode(opRuntime, node, job);
    case 'archive.extract':
      return runArchiveExtractNode(nodeContext, node, job);
    case 'export.url':
      return exportNodeToUrl(storage, node, { graphId, nodeId, inputArtifacts, signal: attemptSignal, attemptToken: job._attemptToken });
    case 'export.internal': {
      const keys = await promoteResults(storage, node, { graphId, nodeId, inputArtifacts, signal: attemptSignal, attemptToken: job._attemptToken });
      await job.log(`Promoted ${keys.length} result(s) for download`);
      return keys;
    }
    default: {
      const pdfKeys = await runPdfPostprocessNode(nodeContext, node, job);
      if (pdfKeys !== null) return pdfKeys;
      if (STORAGE_IMPORT_OPERATIONS.has(node.op)) {
        return importFromCustomerStorage(job, storage, node as Parameters<typeof importFromCustomerStorage>[2], graphNodeJobId(graphId, nodeId));
      }
      if (STORAGE_EXPORT_OPERATIONS.has(node.op)) {
        return exportToCustomerStorage(job, storage, node as Parameters<typeof exportToCustomerStorage>[2], inputArtifacts, graphNodeJobId(graphId, nodeId));
      }
      const runner = NODE_RUNNERS[(node as { op: string }).op];
      if (runner === undefined) throw new Error(`Unsupported graph node operation: ${(node as { op: string }).op}`);
      return runner(nodeContext, node, job);
    }
  }
}

export async function processGraphNodeJob(
  job: Job<ConversionJobData, ConversionJobResult>,
  engine?: ConversionEnginePort,
  storage?: IStorageBackend,
  optimizers: OptimizerRegistry = OPTIMIZERS,
  runtimeOptions?: ProcessGraphNodeRuntimeOptions
): Promise<ConversionJobResult> {
  const startTime = Date.now();
  const attemptSignal = job.signal;
  const graphId = job.data.graphId!;
  const nodeId = job.data.graphNodeId!;
  let scope: ReturnType<typeof scopeStorageObjects> | undefined;

  // Everything the node does, from opening its options on, runs inside this try, so whatever ends the attempt reaches the
  // scheduler through the catch; the job listeners report the ends that never reach it (a stalled or cancelled job).
  try {
    scope = scopeStorageObjects(storage || storageProvider);
    const node = openedNode(job.data.graphNode as GraphNode, graphNodeJobId(graphId, nodeId));
    const effectiveStorage: IStorageBackend = scope.storage;
    const optimizations: NonNullable<ConversionJobResult['optimizations']> = [];
    const fileDurations: number[] = [];
    const nodeWarnings: string[] = [];
    const effectiveEngine = recordingConversions(deadlineBoundEngine(engine || dispatchEngine, job));
    await job.log(`Executing graph node "${nodeId}" (op: ${node.op}) in graph ${graphId}`);
    await job.updateProgress(10);
    attemptSignal.throwIfAborted();
    const inputArtifacts = await resolveInputArtifacts(graphId, node, job.data.inputArtifacts);
    await holdUnitsForInputs(graphId, nodeId, node, inputArtifacts.length, runtimeOptions?.reservationId);
    const nodeContext: NodeContext = { graphId, nodeId, inputArtifacts, storage: effectiveStorage, engine: effectiveEngine, attemptSignal, attemptToken: job._attemptToken, warnings: nodeWarnings };
    const opRuntime: NodeOpRuntime = {
      ...nodeContext,
      fileDurations,
      artifactExtension,
      resolveInputPayload: resolveNodeInputPayload,
      discardOutputFile: discardEngineOutputFile,
      pdfAccessOf,
      mergePasswordsFor,
      requireTargetFormat,
    };

    await enforceSandboxNodeInputs(
      job.data.sandbox,
      node.op,
      job.data.sandboxDerivedArtifacts,
      inputArtifacts,
      effectiveStorage,
      job.data.userId
    );
    const outputKeys = await dispatchGraphNodeOperation({ node, opRuntime, nodeContext, job, optimizers, optimizations, fileDurations });

    await enforceSandboxImportOutputs(job.data.sandbox, node.op, outputKeys, effectiveStorage, job.data.userId);

    const durationMs = Date.now() - startTime;
    await job.updateProgress(100);

    const primaryKey = outputKeys[0] || '';
    const primaryOutput = primaryKey
      ? await describePrimaryOutput(effectiveStorage, primaryKey, node.op === 'archive.extract', node.inputFormat)
      : { mimeType: NO_OUTPUT_MIME_TYPE, size: 0 };

    attemptSignal.throwIfAborted();
    const outputs = [...new Set(outputKeys)];
    if (runtimeOptions?.collector) {
      runtimeOptions.collector.push(...outputs);
    }
    const actualUnits = await nodeCharge(node, inputArtifacts, { outputs: outputs.length, optimizations }, durationMs, effectiveStorage, fileDurations);
    const extras = nodeResultExtras(effectiveEngine.conversions, optimizations, nodeWarnings);
    for (const warning of extras.warnings ?? []) await job.log(`Node "${nodeId}" ${warning}`);
    if (runtimeOptions?.skipScheduler) {
      return {
        jobId: job.id,
        status: 'completed',
        resultKey: primaryKey,
        downloadUrl: primaryKey ? `/api/storage/file/${encodeURIComponent(primaryKey)}` : '',
        filename: path.basename(primaryKey),
        mimeType: primaryOutput.mimeType,
        size: primaryOutput.size,
        durationMs,
        ...extras,
      };
    }
    return finishNodeCompletion({
      graphId,
      nodeId,
      jobId: job.id,
      outputs,
      primaryKey,
      primaryOutput,
      durationMs,
      actualUnits,
      extras,
    });
  } catch (err: unknown) {
    const pastDeadline = attemptSignal.reason instanceof JobTimeoutError;
    const failure: unknown = pastDeadline ? attemptSignal.reason : err;
    const reason = maskFailure(failure);
    if (!runtimeOptions?.skipScheduler && (!attemptSignal.aborted || pastDeadline) && isFinalFailure({ attemptsMade: job.attemptsMade, opts: { attempts: job.opts?.attempts ?? 1 } }, failure)) {
      await graphScheduler.onNodeFailed(graphId, nodeId, reason, ...refusalCodeList(failure));
    }
    throw failure;
  } finally {
    await scope?.releaseAll();
  }
}

/** An export.url node: each input sent to its destination, which is opened here from the node's sealed secrets; the inputs it handed on. */
async function exportNodeToUrl(
  storage: IStorageBackend,
  node: ExportUrlNode,
  run: { graphId: string; nodeId: string; inputArtifacts: string[]; signal: AbortSignal; attemptToken?: string }
): Promise<string[]> {
  const destination = openUrlNodeSecrets(node, graphNodeJobId(run.graphId, run.nodeId));
  if (node.archiveMultipleFiles && run.inputArtifacts.length > 1) {
    const zipFilename = resolveNodeFilename(node.filename, 'archive.zip', 'zip');
    const zipBuf = await bundleMultipleExportArtifacts(storage, run.inputArtifacts, run.signal, zipFilename);
    const outKey = nodeOutputKey('intermediate', run.graphId, run.nodeId, 0, zipFilename, run.attemptToken);
    await storage.saveObject(outKey, zipBuf, registryMimeType('zip'), zipFilename, INTERMEDIATE_TTL_MS);
    await exportArtifactToUrl(storage, outKey, destination.url, node.method || 'PUT', destination.headers, run.signal);
    return [outKey];
  }
  for (const inputKey of run.inputArtifacts) {
    run.signal.throwIfAborted();
    await exportArtifactToUrl(storage, inputKey, destination.url, node.method || 'PUT', destination.headers, run.signal);
  }
  return run.inputArtifacts;
}

/** An export.internal node's inputs kept as results for download: each stored file copied under `results/<graphId>/`; the keys it made. */
async function promoteResults(
  storage: IStorageBackend,
  graphNode: ExportInternalNode,
  run: { graphId: string; nodeId: string; inputArtifacts: string[]; signal: AbortSignal; attemptToken?: string }
): Promise<string[]> {
  if (graphNode.archiveMultipleFiles && run.inputArtifacts.length > 1) {
    const zipFilename = resolveNodeFilename(graphNode.filename, 'archive.zip', 'zip');
    const zipBuf = await bundleMultipleExportArtifacts(storage, run.inputArtifacts, run.signal, zipFilename);
    const promotedKey = nodeOutputKey('results', run.graphId, run.nodeId, 0, zipFilename, run.attemptToken);
    await saveRetainedResult(storage, promotedKey, zipBuf, registryMimeType('zip'), zipFilename);
    return [promotedKey];
  }
  const keys: string[] = [];
  for (const [index, inputKey] of run.inputArtifacts.entries()) {
    run.signal.throwIfAborted();
    const stored = await storage.getObject(inputKey);
    if (!stored) continue;

    try {
      const defaultName = stored.filename || path.basename(inputKey);
      const fallbackExt = path.posix.extname(defaultName).replace(/^\./, '').toLowerCase() || undefined;
      const safeFilename = resolveNodeFilename(
        graphNode.filename,
        defaultName,
        fallbackExt,
        index,
        run.inputArtifacts.length
      );
      const promotedKey = nodeOutputKey('results', run.graphId, run.nodeId, index, safeFilename, run.attemptToken);
      await saveRetainedResultFromStored(storage, inputKey, stored, promotedKey, safeFilename, run.signal);
      keys.push(promotedKey);
    } finally {
      await stored.release?.().catch(() => undefined);
    }
  }
  return keys;
}

/** `work`, or the abort reason as soon as `signal` fires, so an optimiser that ignores the signal cannot hold the job past its deadline. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Headers the worker sets itself from the stored artifact; a customer-supplied copy would misdescribe the body. */
const EXPORT_FRAMING_HEADERS: ReadonlySet<string> = new Set(['content-type', 'content-length']);

function withoutFramingHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !EXPORT_FRAMING_HEADERS.has(name.toLowerCase())));
}

/**
 * Streams one stored artifact to the destination URL and fails unless it answers 2xx. The destination is checked before
 * the artifact is opened, and the artifact is closed whatever the request does. A redirect is not followed: the body is
 * a stream that cannot be sent again, so `safeFetch` refuses it with `OutboundRequestBlockedError`.
 */
export async function exportArtifactToUrl(
  storage: IStorageBackend,
  inputKey: string,
  url: string,
  method: string,
  customerHeaders: Record<string, string> | undefined,
  signal: AbortSignal
): Promise<void> {
  assertSafeCustomHeaders(customerHeaders);
  const stat = await storage.stat(inputKey);
  if (!stat) {
    throw new GraphExportError(`Input artifact "${inputKey}" not found in storage`);
  }
  await assertPublicOutboundUrl(url);
  const stream = await storage.openReadStream(inputKey);
  if (!stream) {
    throw new GraphExportError(`Input artifact "${inputKey}" not found in storage`);
  }
  const body = Readable.from(stream);
  try {
    const response = await safeFetch(url, {
      method,
      body,
      duplex: 'half',
      headers: {
        ...withoutFramingHeaders(customerHeaders),
        'Content-Type': stat.mimeType || 'application/octet-stream',
        'Content-Length': String(stat.size),
      },
      signal,
    });
    await response.body?.cancel?.().catch(() => undefined);
    if (!response.ok) {
      throw new GraphExportError(
        `Export of "${inputKey}" failed: destination answered HTTP ${response.status}`,
        response.status
      );
    }
  } finally {
    body.destroy();
    (stream as { destroy?: () => void }).destroy?.();
  }
}

/** The input files of `node`: those its job carries, else the outputs of the nodes it names; none for a node that names none. */
async function resolveInputArtifacts(graphId: string, node: GraphNode, providedArtifacts?: string[]): Promise<string[]> {
  if (providedArtifacts && providedArtifacts.length > 0) {
    return providedArtifacts;
  }
  if (!('input' in node) || !node.input) return [];
  return graphScheduler.getNodeOutputs(graphId, node.input);
}

export interface GraphArchiveExtractOptions {
  password?: string;
  skipLinks?: boolean;
  collisionPolicy?: 'error' | 'overwrite' | 'rename';
  entries?: string[];
  signal?: AbortSignal;
}

function archiveExtractOptionsOf(
  node: { entries?: string[]; options?: GraphArchiveExtractOptions },
  signal: AbortSignal
): GraphArchiveExtractOptions {
  return {
    ...node.options,
    entries: node.entries ?? node.options?.entries,
    signal,
  };
}

function finalizeDecompressedArchive(
  uncompressed: Buffer,
  compressedSize: number,
  effectiveLimits: ArchiveExtractionLimits,
  target: { forceTar: boolean; effectiveFilename: string; suffixPattern: RegExp },
  resolvedOptions: GraphArchiveExtractOptions & { limits?: ArchiveExtractionLimits }
): Promise<{ filename: string; buffer: Buffer }[]> | { filename: string; buffer: Buffer }[] {
  if (uncompressed.length > effectiveLimits.MAX_UNCOMPRESSED_SIZE) {
    throw new DecompressionLimitError(
      `Archive bomb detected: uncompressed size exceeds limit of ${effectiveLimits.MAX_UNCOMPRESSED_SIZE} bytes`
    );
  }
  if (exceedsArchiveRatio(uncompressed.length, compressedSize, effectiveLimits.MAX_RATIO)) {
    throw new DecompressionLimitError(
      `Archive bomb detected: compression ratio exceeds ${effectiveLimits.MAX_RATIO}:1 limit`
    );
  }
  if (target.forceTar || uncompressed.subarray(257, 262).toString('ascii') === 'ustar') {
    return extractTarArchive(uncompressed, resolvedOptions);
  }
  const stem = path.basename(target.effectiveFilename).replace(target.suffixPattern, '') || 'decompressed.bin';
  return [{ filename: stem, buffer: uncompressed }];
}

const TAR_GZ_EXTS: ReadonlySet<string> = new Set(['tar', 'tar.gz', 'tgz', 'gz']);
const XZ_EXTS: ReadonlySet<string> = new Set(['tar.xz', 'txz', 'xz']);
const ZSTD_EXTS: ReadonlySet<string> = new Set(['tar.zst', 'tzst', 'zst', 'zstd']);

export async function extractGraphArchiveEntries(
  effectiveFilename: string,
  archiveBuffer: Buffer,
  entriesOrOptions?: string[] | GraphArchiveExtractOptions,
  limits?: ArchiveExtractionLimits,
  options?: GraphArchiveExtractOptions
): Promise<{ filename: string; buffer: Buffer }[]> {
  const inlineOptions = entriesOrOptions && !Array.isArray(entriesOrOptions) ? entriesOrOptions : options;
  const entries = Array.isArray(entriesOrOptions) ? entriesOrOptions : inlineOptions?.entries;
  const resolvedOptions = { ...inlineOptions, entries, limits };
  const effectiveLimits = limits ?? ARCHIVE_SECURITY_LIMITS;
  const ext = artifactExtension(effectiveFilename, effectiveFilename);
  if (TAR_GZ_EXTS.has(ext)) {
    const uncompressed = ext === 'tar' ? archiveBuffer : await gunzipStreamingWithLimits(archiveBuffer, limits);
    if (ext === 'gz' && uncompressed.subarray(257, 262).toString('ascii') !== 'ustar') {
      const stem = path.basename(effectiveFilename).replace(/\.gz$/i, '') || 'decompressed.bin';
      return [{ filename: stem, buffer: uncompressed }];
    }
    return extractTarArchive(uncompressed, resolvedOptions);
  }
  if (isWrapperSource(ext)) {
    const unpacked = unpackWrapperSource(ext, archiveBuffer, effectiveLimits);
    if (unpacked.isTar) return extractTarArchive(unpacked.payload, resolvedOptions);
    const stem = path.basename(effectiveFilename).replace(/\.(?:bz2|bz|lz|lzo|rz)$/i, '') || 'decompressed.bin';
    return [{ filename: stem, buffer: unpacked.payload }];
  }
  if (XZ_EXTS.has(ext)) {
    const uncompressed = await decompressXz(archiveBuffer, resolvedOptions);
    return finalizeDecompressedArchive(uncompressed, archiveBuffer.length, effectiveLimits, { forceTar: ext !== 'xz', effectiveFilename, suffixPattern: /\.xz$/i }, resolvedOptions);
  }
  if (ZSTD_EXTS.has(ext)) {
    const uncompressed = await decompressZstdNative(archiveBuffer, {
      signal: resolvedOptions.signal,
      maxOutputBytes: effectiveLimits.MAX_UNCOMPRESSED_SIZE,
    });
    return finalizeDecompressedArchive(uncompressed, archiveBuffer.length, effectiveLimits, { forceTar: ext === 'tar.zst' || ext === 'tzst', effectiveFilename, suffixPattern: /\.(?:zst|zstd)$/i }, resolvedOptions);
  }
  if (ext === '7z' || ext === 'tar.7z') {
    const extracted = await extract7zArchiveAsync(archiveBuffer, resolvedOptions);
    if (ext === 'tar.7z' && extracted.length === 1 && extracted[0].buffer.subarray(257, 262).toString('ascii') === 'ustar') {
      return extractTarArchive(extracted[0].buffer, resolvedOptions);
    }
    return extracted;
  }
  if (ext === 'rar') return extractRarArchive(archiveBuffer, resolvedOptions);
  return extractZipArchive(archiveBuffer, resolvedOptions);
}
