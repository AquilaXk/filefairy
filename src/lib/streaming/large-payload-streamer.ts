/**
 * Large Payload Streaming & Endurance Soak Engine
 *
 * Implements bounded-buffer chunked streaming for processing massive payloads
 * (up to 2GB+) with constant O(1) heap consumption and zero file descriptor leaks.
 *
 * Standards Compliance:
 * - W3C Streams API / Node.js Stream 3
 * - Strict backpressure signaling via highWaterMark
 * - ISO/IEC 10118-3 SHA-256 streaming verification
 */

import { Readable, Transform, TransformCallback, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IStorageBackend } from '../storage';
import { assertCompoundFileKindInObject, assertNotSpoofedFile } from '../security/file-guard';
import { createLogger } from '../logger';

const log = createLogger('streaming/large-payload-streamer');

export interface LargePayloadStreamConfig {
  /** Size of individual transfer chunks in bytes. Default: 64KB (65,536 bytes) */
  chunkSizeBytes?: number;
  /** High water mark threshold for backpressure control. Default: 64KB */
  highWaterMark?: number;
  /** Maximum allowable peak JS heap delta in MB. Default: 50MB */
  maxHeapDeltaMb?: number;
  /** Optional AbortSignal to terminate stream processing early */
  signal?: AbortSignal;
  /** Optional transform engine stream or factory to route payload through real conversion (e.g. tar/zstd/gzip) */
  transformEngine?: NodeJS.ReadWriteStream | (() => NodeJS.ReadWriteStream);
}

export interface StreamProcessingResult {
  totalBytesProcessed: number;
  totalChunks: number;
  elapsedMs: number;
  throughputMbPerSec: number;
  sha256Digest: string;
  peakHeapUsedDeltaBytes: number;
}

export interface SoakIterationStats {
  iteration: number;
  bytesProcessed: number;
  elapsedMs: number;
  throughputMbPerSec: number;
  heapUsedMb: number;
  rssMb: number;
  externalMb?: number;
  arrayBuffersMb?: number;
  activeResourcesCount?: number;
  openFds: number;
}

export interface SoakSessionReport {
  totalIterations: number;
  totalBytesProcessed: number;
  totalDurationMs: number;
  averageThroughputMbPerSec: number;
  initialHeapMb: number;
  finalHeapMb: number;
  peakHeapMb: number;
  initialRssMb: number;
  finalRssMb: number;
  peakRssMb: number;
  rssDeltaMb: number;
  initialExternalMb: number;
  finalExternalMb: number;
  externalDeltaMb: number;
  initialArrayBuffersMb: number;
  finalArrayBuffersMb: number;
  arrayBuffersDeltaMb: number;
  initialActiveResources: number;
  finalActiveResources: number;
  initialFds: number;
  finalFds: number;
  fdDelta: number;
  isMemoryStable: boolean;
  lastIterationDigest: string;
  history: SoakIterationStats[];
}

/**
 * Returns current count of open file descriptors on Unix-like environments.
 */
export function getOpenFileDescriptorCount(): number {
  try {
    if (fs.existsSync('/proc/self/fd')) {
      return fs.readdirSync('/proc/self/fd').length;
    }
    if (fs.existsSync('/dev/fd')) {
      return fs.readdirSync('/dev/fd').length;
    }
  } catch {
    // Platform does not support /proc/self/fd or /dev/fd enumeration
  }
  return 0;
}

/**
 * Creates a deterministic, backpressure-controlled synthetic Readable stream
 * of arbitrary total size (e.g. 2GB) that consumes O(1) heap memory.
 *
 * @param totalSizeBytes Total byte length of the synthetic stream to produce.
 * @param chunkSizeBytes Size of each generated buffer chunk. Default: 64KB.
 */
export function createDeterministicSyntheticStream(
  totalSizeBytes: number,
  chunkSizeBytes: number = 64 * 1024
): Readable {
  const safeChunkSize = Math.max(1, Math.floor(chunkSizeBytes || 64 * 1024));
  const safeTotalSize = Math.max(0, Math.floor(totalSizeBytes || 0));
  let bytesRemaining = safeTotalSize;
  let chunkSequence = 0;

  // Pre-allocate a single reusable template block bounded to max of min(totalSize, chunkSize) or 1 byte
  const templateSize = Math.max(
    1,
    Math.min(safeTotalSize > 0 ? safeTotalSize : safeChunkSize, safeChunkSize)
  );
  const templateBlock = Buffer.alloc(templateSize);
  for (let i = 0; i < templateSize; i++) {
    templateBlock[i] = (i + (i >> 8)) & 0xff;
  }

  return new Readable({
    highWaterMark: safeChunkSize,
    read() {
      if (bytesRemaining <= 0) {
        this.push(null);
        return;
      }

      const currentChunkSize = Math.min(bytesRemaining, safeChunkSize);
      bytesRemaining -= currentChunkSize;
      chunkSequence++;

      // Clone from reusable template, marking header with sequence index for uniqueness
      const chunk = Buffer.alloc(currentChunkSize);
      for (let offset = 0; offset < currentChunkSize; offset += templateSize) {
        const copyLen = Math.min(templateSize, currentChunkSize - offset);
        templateBlock.copy(chunk, offset, 0, copyLen);
      }

      if (currentChunkSize >= 8) {
        chunk.writeUInt32BE(chunkSequence, 0);
        chunk.writeUInt32BE(bytesRemaining >>> 0, 4);
      }

      this.push(chunk);
    },
  });
}

const TAR_BLOCK_SIZE = 512;
const TAR_NAME_FIELD_LENGTH = 100;
const TAR_END_OF_ARCHIVE_BLOCKS = 2;
/** Largest size the 11-digit octal ustar size field can hold. */
const TAR_MAX_ENTRY_SIZE = 0o77777777777;

/**
 * Streams raw binary payload into an authentic POSIX ustar TAR archive container stream.
 * The stream must carry exactly `totalSize` bytes, the size written in the header.
 */
export class TarStreamingPacker extends Transform {
  private readonly filename: string;
  private readonly totalSize: number;
  private headerPushed: boolean = false;
  private bytesWritten: number = 0;

  constructor(filename: string, totalSize: number, highWaterMark?: number) {
    super({ highWaterMark: highWaterMark ?? 64 * 1024 });
    if (!Number.isSafeInteger(totalSize) || totalSize < 0 || totalSize > TAR_MAX_ENTRY_SIZE) {
      throw new Error(`TAR entry size must be an integer from 0 to ${TAR_MAX_ENTRY_SIZE} bytes, got ${totalSize}`);
    }
    if (Buffer.byteLength(filename, 'ascii') > TAR_NAME_FIELD_LENGTH || /[^\x20-\x7e]/.test(filename)) {
      throw new Error(`TAR entry name must be at most ${TAR_NAME_FIELD_LENGTH} printable ASCII characters: "${filename}"`);
    }
    this.filename = filename;
    this.totalSize = totalSize;
  }

  private pushHeader(): void {
    const header = Buffer.alloc(TAR_BLOCK_SIZE);
    header.write(this.filename, 0, TAR_NAME_FIELD_LENGTH, 'ascii');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(this.totalSize.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let chksum = 0;
    for (let i = 0; i < TAR_BLOCK_SIZE; i++) chksum += header[i];
    header.write(chksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    this.push(header);
    this.headerPushed = true;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    if (!this.headerPushed) {
      this.pushHeader();
    }
    this.bytesWritten += chunk.length;
    if (this.bytesWritten > this.totalSize) {
      callback(new Error(`TAR entry "${this.filename}" received ${this.bytesWritten} bytes but its header declares ${this.totalSize}`));
      return;
    }
    this.push(chunk);
    callback();
  }

  override _flush(callback: TransformCallback): void {
    if (this.bytesWritten !== this.totalSize) {
      callback(new Error(`TAR entry "${this.filename}" received ${this.bytesWritten} bytes but its header declares ${this.totalSize}`));
      return;
    }
    // A zero-byte entry still needs its header block.
    if (!this.headerPushed) {
      this.pushHeader();
    }
    const pad = (TAR_BLOCK_SIZE - (this.bytesWritten % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
    if (pad > 0) {
      this.push(Buffer.alloc(pad));
    }
    // POSIX ustar requires two 512-byte zero blocks at end of archive
    this.push(Buffer.alloc(TAR_BLOCK_SIZE * TAR_END_OF_ARCHIVE_BLOCKS));
    callback();
  }
}

export function createTarStreamPacker(
  filename: string,
  totalSize: number,
  highWaterMark?: number
): TarStreamingPacker {
  return new TarStreamingPacker(filename, totalSize, highWaterMark);
}

/**
 * Stream transform calculating SHA-256 digest and byte telemetry without buffering full stream.
 */
export class StreamingHashAndMetricsTransform extends Transform {
  private readonly hash: crypto.Hash;
  private bytesCount: number = 0;
  private chunkCount: number = 0;
  private finalizedDigest: string = '';

  constructor(highWaterMark?: number) {
    super({ highWaterMark: highWaterMark ?? 64 * 1024 });
    this.hash = crypto.createHash('sha256');
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytesCount += chunk.length;
    this.chunkCount++;
    this.hash.update(chunk);
    // Forward chunk downstream to enable pipeline chaining
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    this.finalizedDigest = this.hash.digest('hex');
    callback();
  }

  getMetrics(): { totalBytes: number; totalChunks: number; digest: string } {
    return {
      totalBytes: this.bytesCount,
      totalChunks: this.chunkCount,
      digest: this.finalizedDigest,
    };
  }
}

/**
 * Streams a large payload through the metrics pipeline, tracking heap delta,
 * throughput, and SHA-256 checksum without accumulating buffers in memory.
 */
export async function streamProcessLargePayload(
  inputStream: Readable,
  config: LargePayloadStreamConfig = {}
): Promise<StreamProcessingResult> {
  const initialHeap = process.memoryUsage().heapUsed;
  let peakHeap = initialHeap;
  const startTime = Date.now();

  const metricsTransform = new StreamingHashAndMetricsTransform(config.highWaterMark);

  let totalBytes = 0;
  let totalChunks = 0;

  const sink = new Writable({
    highWaterMark: config.highWaterMark ?? 64 * 1024,
    write(chunk: Buffer, _encoding, callback) {
      totalBytes += chunk.length;
      totalChunks++;

      const currentHeap = process.memoryUsage().heapUsed;
      if (currentHeap > peakHeap) {
        peakHeap = currentHeap;
      }
      callback();
    },
  });

  const engineStream = typeof config.transformEngine === 'function'
    ? config.transformEngine()
    : config.transformEngine;

  const pipelineStreams: ReadonlyArray<
    NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream
  > = engineStream
    ? [inputStream, engineStream, metricsTransform, sink]
    : [inputStream, metricsTransform, sink];

  // The signal destroys every stage as soon as it aborts; an aborted run rejects with an
  // AbortError because its partial digest and byte counts describe no complete payload.
  await pipeline(pipelineStreams, { signal: config.signal });

  const elapsedMs = Math.max(1, Date.now() - startTime);
  const throughputMbPerSec = (totalBytes / (1024 * 1024)) / (elapsedMs / 1000);
  const metrics = metricsTransform.getMetrics();
  const peakHeapUsedDeltaBytes = Math.max(0, peakHeap - initialHeap);

  return {
    totalBytesProcessed: totalBytes,
    totalChunks,
    elapsedMs,
    throughputMbPerSec,
    sha256Digest: metrics.digest,
    peakHeapUsedDeltaBytes,
  };
}

/**
 * Controller executing long-running endurance soak sessions with telemetry and leak detection.
 */
export class EnduranceSoakController {
  private abortController: AbortController | null = null;
  private isRunning: boolean = false;

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
    this.isRunning = false;
  }

  get active(): boolean {
    return this.isRunning;
  }

  private sampleProcessMetrics(): {
    heapMb: number;
    rssMb: number;
    externalMb: number;
    arrayBuffersMb: number;
    activeResources: number;
    fds: number;
  } {
    const mem = process.memoryUsage();
    return {
      heapMb: mem.heapUsed / (1024 * 1024),
      rssMb: mem.rss / (1024 * 1024),
      externalMb: (mem.external || 0) / (1024 * 1024),
      arrayBuffersMb: (mem.arrayBuffers || 0) / (1024 * 1024),
      activeResources: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : 0,
      fds: getOpenFileDescriptorCount(),
    };
  }

  /**
   * Executes continuous streaming conversion cycles for a specified duration or iteration count.
   */
  async runSoakSession(options: {
    durationMs?: number;
    maxIterations?: number;
    bytesPerIteration?: number;
    chunkSizeBytes?: number;
    warmupIterations?: number;
    transformEngineFactory?: () => NodeJS.ReadWriteStream;
    onProgress?: (stats: SoakIterationStats) => void;
  }): Promise<SoakSessionReport> {
    this.abortController = new AbortController();
    this.isRunning = true;

    const {
      durationMs = 60_000,
      maxIterations = 100,
      bytesPerIteration = 10 * 1024 * 1024, // 10MB per iteration default
      chunkSizeBytes = 64 * 1024,
      warmupIterations = 3,
      transformEngineFactory,
      onProgress,
    } = options;

    if (typeof global.gc === 'function') {
      global.gc();
    }

    const initial = this.sampleProcessMetrics();
    const initialFds = initial.fds;
    const initialHeapMb = initial.heapMb;
    const initialRssMb = initial.rssMb;
    const initialExternalMb = initial.externalMb;
    const initialArrayBuffersMb = initial.arrayBuffersMb;
    const initialActiveResources = initial.activeResources;

    let peakHeapMb = initialHeapMb;
    let peakRssMb = initialRssMb;
    let postWarmupHeapMb = initialHeapMb;
    let postWarmupRssMb = initialRssMb;
    let postWarmupExternalMb = initial.externalMb;
    let postWarmupArrayBuffersMb = initial.arrayBuffersMb;
    let postWarmupFds = initialFds;

    const history: SoakIterationStats[] = [];
    const sessionStartTime = Date.now();
    let iteration = 0;
    let totalBytes = 0;
    let lastIterationDigest = '';

    try {
      while (
        this.isRunning &&
        !this.abortController.signal.aborted &&
        iteration < maxIterations &&
        Date.now() - sessionStartTime < durationMs
      ) {
        iteration++;
        const iterStream = createDeterministicSyntheticStream(bytesPerIteration, chunkSizeBytes);
        let result: StreamProcessingResult;
        try {
          result = await streamProcessLargePayload(iterStream, {
            chunkSizeBytes,
            signal: this.abortController.signal,
            transformEngine: transformEngineFactory ? transformEngineFactory() : undefined,
          });
        } catch (err: unknown) {
          // An iteration interrupted by abort() ends the session; it is not counted.
          if (this.abortController.signal.aborted && (err as Error)?.name === 'AbortError') {
            iteration--;
            break;
          }
          throw err;
        }

        totalBytes += result.totalBytesProcessed;
        lastIterationDigest = result.sha256Digest;

        const current = this.sampleProcessMetrics();
        const currentHeapMb = current.heapMb;
        const currentRssMb = current.rssMb;
        const currentExternalMb = current.externalMb;
        const currentArrayBuffersMb = current.arrayBuffersMb;
        const currentActiveResources = current.activeResources;
        const currentFds = current.fds;

        if (currentHeapMb > peakHeapMb) {
          peakHeapMb = currentHeapMb;
        }
        if (currentRssMb > peakRssMb) {
          peakRssMb = currentRssMb;
        }

        if (iteration === warmupIterations) {
          if (typeof global.gc === 'function') {
            global.gc();
          }
          const warmup = this.sampleProcessMetrics();
          postWarmupHeapMb = warmup.heapMb;
          postWarmupRssMb = warmup.rssMb;
          postWarmupExternalMb = warmup.externalMb;
          postWarmupArrayBuffersMb = warmup.arrayBuffersMb;
          postWarmupFds = warmup.fds;
        }

        const stats: SoakIterationStats = {
          iteration,
          bytesProcessed: result.totalBytesProcessed,
          elapsedMs: result.elapsedMs,
          throughputMbPerSec: result.throughputMbPerSec,
          heapUsedMb: currentHeapMb,
          rssMb: currentRssMb,
          externalMb: currentExternalMb,
          arrayBuffersMb: currentArrayBuffersMb,
          activeResourcesCount: currentActiveResources,
          openFds: currentFds,
        };

        history.push(stats);
        onProgress?.(stats);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    } finally {
      this.isRunning = false;
    }

    if (typeof global.gc === 'function') {
      global.gc();
    }

    const finalMem = process.memoryUsage();
    const finalHeapMb = finalMem.heapUsed / (1024 * 1024);
    const finalRssMb = finalMem.rss / (1024 * 1024);
    const finalExternalMb = (finalMem.external || 0) / (1024 * 1024);
    const finalArrayBuffersMb = (finalMem.arrayBuffers || 0) / (1024 * 1024);
    const finalActiveResources = typeof process.getActiveResourcesInfo === 'function'
      ? process.getActiveResourcesInfo().length
      : 0;
    const finalFds = getOpenFileDescriptorCount();
    const totalDurationMs = Math.max(1, Date.now() - sessionStartTime);
    const averageThroughputMbPerSec = (totalBytes / (1024 * 1024)) / (totalDurationMs / 1000);

    // Memory is considered stable if heap growth post-warmup is bounded under 35MB
    const heapGrowthPostWarmupMb = Math.max(0, finalHeapMb - postWarmupHeapMb);
    const rssDeltaMb = Math.max(0, finalRssMb - postWarmupRssMb);
    const externalDeltaMb = Math.max(0, finalExternalMb - postWarmupExternalMb);
    const arrayBuffersDeltaMb = Math.max(0, finalArrayBuffersMb - postWarmupArrayBuffersMb);
    // Descriptors opened by startup and closed during warm-up are not a leak; only growth after warm-up counts.
    const fdDelta = Math.max(0, finalFds - postWarmupFds);
    const isMemoryStable = heapGrowthPostWarmupMb < 35 && fdDelta <= 3;

    return {
      totalIterations: iteration,
      totalBytesProcessed: totalBytes,
      totalDurationMs,
      averageThroughputMbPerSec,
      initialHeapMb,
      finalHeapMb,
      peakHeapMb,
      initialRssMb,
      finalRssMb,
      peakRssMb,
      rssDeltaMb,
      initialExternalMb,
      finalExternalMb,
      externalDeltaMb,
      initialArrayBuffersMb,
      finalArrayBuffersMb,
      arrayBuffersDeltaMb,
      initialActiveResources,
      finalActiveResources,
      initialFds,
      finalFds,
      fdDelta,
      isMemoryStable,
      lastIterationDigest,
      history,
    };
  }
}

export interface StreamToStorageOptions {
  filename: string;
  mimeType: string;
  expectedTotalSize: number;
  sourceExtension: string;
  storage: IStorageBackend;
  partSizeBytes?: number; // default 5MB (5 * 1024 * 1024)
  /** Maximum total payload bytes accepted by the stream (default 10 GiB). */
  maxTotalBytes?: number;
  signal?: AbortSignal;
  /** The account the file belongs to: its key lies under `conversions/<id>/`, where the erasure of the account finds it. */
  ownerUserId?: string;
}

export interface StreamToStorageResult {
  storageKey: string;
  uploadId: string;
  totalBytes: number;
  totalParts: number;
  sha256Digest: string;
  elapsedMs: number;
  peakHeapDeltaBytes: number;
}

export type StreamPayloadInput =
  | Readable
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | Buffer | string>
  | Buffer
  | Uint8Array;

const DEFAULT_MAX_STREAM_BYTES = 10 * 1024 * 1024 * 1024;
const HEAP_SAMPLE_INTERVAL_BYTES = 16 * 1024 * 1024;

function toZeroCopyBuffer(chunk: Uint8Array | Buffer | string): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return Buffer.from(chunk);
}

/**
 * Universal async chunk generator supporting both Node.js Readable streams and W3C ReadableStream.
 */
async function* getStreamChunkGenerator(
  stream: StreamPayloadInput
): AsyncGenerator<Buffer> {
  if (Buffer.isBuffer(stream)) {
    yield stream;
    return;
  }
  if (stream instanceof Uint8Array) {
    yield toZeroCopyBuffer(stream);
    return;
  }
  const candidate = stream as {
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | Buffer | string>;
    getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array | Buffer }>; releaseLock: () => void };
  };
  if (typeof candidate[Symbol.asyncIterator] === 'function') {
    for await (const chunk of candidate as AsyncIterable<Uint8Array | Buffer | string>) {
      yield toZeroCopyBuffer(chunk);
    }
  } else if (typeof candidate.getReader === 'function') {
    const reader = candidate.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          yield toZeroCopyBuffer(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    throw new Error('Unsupported stream: stream object must provide async iterator or getReader() method.');
  }
}

/**
 * Pipes an incoming ReadableStream/Readable directly to storage multipart upload
 * with bounded O(1) heap memory consumption (<= 50MB) and early MIME magic sniffing.
 */
export async function pipeStreamToStorageMultipart(
  stream: StreamPayloadInput,
  options: StreamToStorageOptions
): Promise<StreamToStorageResult> {
  const {
    filename,
    mimeType,
    expectedTotalSize,
    sourceExtension,
    storage,
    partSizeBytes = 5 * 1024 * 1024, // 5MB standard multipart part size
    maxTotalBytes = DEFAULT_MAX_STREAM_BYTES,
    signal,
    ownerUserId,
  } = options;

  const startTime = Date.now();
  const initialHeap = process.memoryUsage().heapUsed;
  let peakHeap = initialHeap;
  let nextHeapSampleBytes = HEAP_SAMPLE_INTERVAL_BYTES;

  const generator = getStreamChunkGenerator(stream);

  // 1. Accumulate initial chunks (up to 64KB) for early MIME magic sniffing
  const SNIFF_HEADER_BYTES = 64 * 1024;
  const initialChunks: Buffer[] = [];
  let initialBytes = 0;

  let firstResult = await generator.next();
  if (firstResult.done || !firstResult.value || firstResult.value.length === 0) {
    throw new Error('File payload is empty (0 bytes).');
  }

  while (!firstResult.done && firstResult.value && firstResult.value.length > 0) {
    initialBytes += firstResult.value.length;
    if (initialBytes > maxTotalBytes) {
      throw new Error(`Stream payload exceeds maximum allowed size of ${maxTotalBytes} bytes.`);
    }
    initialChunks.push(firstResult.value);
    if (initialBytes >= SNIFF_HEADER_BYTES) {
      break;
    }
    firstResult = await generator.next();
  }

  const initialBuffer = Buffer.concat(initialChunks);
  const headerSlice = initialBuffer.length > SNIFF_HEADER_BYTES
    ? initialBuffer.subarray(0, SNIFF_HEADER_BYTES)
    : initialBuffer;
  // Fail-closed verification against spoofed file extensions using initial-chunk MIME magic sniffing
  assertNotSpoofedFile(headerSlice, sourceExtension, filename);

  // 2. Initiate multipart session in storage
  const init = await storage.initiateMultipartUpload(filename, mimeType, expectedTotalSize, ownerUserId, partSizeBytes);
  const uploadId = init.uploadId;

  const hasher = crypto.createHash('sha256');
  let totalBytes = 0;
  let partNumber = 1;
  let currentPartChunks: Buffer[] = [];
  let currentPartBytes = 0;

  const sampleHeapIfDue = () => {
    if (totalBytes >= nextHeapSampleBytes) {
      const curHeap = process.memoryUsage().heapUsed;
      if (curHeap > peakHeap) {
        peakHeap = curHeap;
      }
      nextHeapSampleBytes = totalBytes + HEAP_SAMPLE_INTERVAL_BYTES;
    }
  };

  const appendChunkAndFlushParts = async (chunk: Buffer): Promise<void> => {
    totalBytes += chunk.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Stream payload exceeds maximum allowed size of ${maxTotalBytes} bytes.`);
    }
    hasher.update(chunk);
    sampleHeapIfDue();

    let offset = 0;
    const needed = partSizeBytes - currentPartBytes;
    if (chunk.length >= needed) {
      if (needed > 0) {
        currentPartChunks.push(chunk.subarray(0, needed));
        const partBuffer = currentPartChunks.length === 1
          ? currentPartChunks[0]
          : Buffer.concat(currentPartChunks);
        await storage.uploadPart(uploadId, partNumber++, partBuffer);
        currentPartChunks = [];
        currentPartBytes = 0;
        offset = needed;
      }
      while (chunk.length - offset >= partSizeBytes) {
        await storage.uploadPart(uploadId, partNumber++, chunk.subarray(offset, offset + partSizeBytes));
        offset += partSizeBytes;
      }
    }
    if (offset < chunk.length) {
      const tail = offset === 0 ? chunk : chunk.subarray(offset);
      currentPartChunks.push(tail);
      currentPartBytes += tail.length;
    }
  };

  try {
    await appendChunkAndFlushParts(initialBuffer);

    for await (const chunk of generator) {
      if (signal?.aborted) {
        throw new Error('Streaming upload aborted by client signal.');
      }
      if (chunk.length === 0) continue;
      await appendChunkAndFlushParts(chunk);
    }

    // Upload remaining trailing chunk if any, or if no parts were uploaded yet
    if (currentPartBytes > 0 || partNumber === 1) {
      const finalPartBuffer = currentPartChunks.length === 1
        ? currentPartChunks[0]
        : Buffer.concat(currentPartChunks);
      await storage.uploadPart(uploadId, partNumber++, finalPartBuffer);
      currentPartChunks = [];
      currentPartBytes = 0;
    }

    const finalHeap = process.memoryUsage().heapUsed;
    if (finalHeap > peakHeap) {
      peakHeap = finalHeap;
    }

    const completed = await storage.completeMultipartUpload(uploadId);
    try {
      await assertCompoundFileKindInObject(storage, completed.key, totalBytes, headerSlice, sourceExtension, filename);
    } catch (spoofErr) {
      try {
        await storage.deleteObject(completed.key);
      } catch (cleanupErr) {
        log.warn('Failed to delete rejected streamed upload object', { key: completed.key, error: cleanupErr });
      }
      throw spoofErr;
    }
    const elapsedMs = Math.max(1, Date.now() - startTime);
    const sha256Digest = hasher.digest('hex');
    const peakHeapDeltaBytes = Math.max(0, peakHeap - initialHeap);

    return {
      storageKey: completed.key,
      uploadId,
      totalBytes,
      totalParts: partNumber - 1,
      sha256Digest,
      elapsedMs,
      peakHeapDeltaBytes,
    };
  } catch (err) {
    try {
      await storage.abortMultipartUpload(uploadId);
    } catch (abortErr) {
      log.warn('Failed to abort multipart upload after stream failure', { uploadId, error: abortErr });
    }
    throw err;
  }
}

