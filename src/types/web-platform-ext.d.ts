/**
 * Ambient Web Platform extensions not yet included in TypeScript's default DOM lib:
 * WebGPU, Navigator.deviceMemory, OPFS sync access handles & async directory iteration,
 * and WebCodecs HEVC/AAC encoder config extensions.
 */

interface GPUAdapterInfo {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
}

interface GPUSupportedLimits {
  readonly maxComputeWorkgroupSizeX?: number;
  readonly maxComputeWorkgroupSizeY?: number;
  readonly maxComputeWorkgroupSizeZ?: number;
  readonly maxComputeInvocationsPerWorkgroup?: number;
  readonly maxBufferSize?: number;
  readonly maxStorageBufferBindingSize?: number;
}

interface GPUSupportedFeatures extends ReadonlySet<string> {
  [Symbol.iterator](): IterableIterator<string>;
}

interface GPUAdapter {
  readonly features?: GPUSupportedFeatures | Iterable<string> | { forEach(callbackfn: (feature: string) => void): void };
  readonly limits?: GPUSupportedLimits;
  readonly info?: GPUAdapterInfo;
  requestAdapterInfo?(): Promise<GPUAdapterInfo>;
  requestDevice(descriptor?: Record<string, unknown>): Promise<GPUDevice>;
}

interface GPUShaderModule {
  readonly label?: string;
}

interface GPUBuffer {
  destroy(): void;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
}

interface GPUBindGroupLayout {
  readonly label?: string;
}

interface GPUBindGroup {
  readonly label?: string;
}

interface GPUComputePipeline {
  getBindGroupLayout(index: number): GPUBindGroupLayout;
}

interface GPUComputePassEncoder {
  setPipeline(pipeline: GPUComputePipeline): void;
  setBindGroup(index: number, bindGroup: GPUBindGroup): void;
  dispatchWorkgroups(workgroupCountX: number, workgroupCountY?: number, workgroupCountZ?: number): void;
  end(): void;
}

interface GPUCommandBuffer {
  readonly label?: string;
}

interface GPUCommandEncoder {
  beginComputePass(): GPUComputePassEncoder;
  copyBufferToBuffer(
    source: GPUBuffer,
    sourceOffset: number,
    destination: GPUBuffer,
    destinationOffset: number,
    size: number
  ): void;
  finish(): GPUCommandBuffer;
}

interface GPUQueue {
  writeBuffer(
    buffer: GPUBuffer,
    bufferOffset: number,
    data: BufferSource | SharedArrayBuffer,
    dataOffset?: number,
    size?: number
  ): void;
  submit(commandBuffers: Iterable<GPUCommandBuffer>): void;
}

interface GPUDevice {
  readonly queue: GPUQueue;
  createShaderModule(descriptor: { code: string; label?: string }): GPUShaderModule;
  createBuffer(descriptor: { size: number; usage: number; mappedAtCreation?: boolean; label?: string }): GPUBuffer;
  createComputePipeline(descriptor: {
    layout: 'auto' | object;
    compute: { module: GPUShaderModule; entryPoint?: string };
  }): GPUComputePipeline;
  createBindGroup(descriptor: {
    layout: GPUBindGroupLayout;
    entries: Array<{ binding: number; resource: { buffer: GPUBuffer; offset?: number; size?: number } }>;
  }): GPUBindGroup;
  createCommandEncoder(): GPUCommandEncoder;
}

interface GPU {
  requestAdapter(options?: { powerPreference?: 'low-power' | 'high-performance'; forceFallbackAdapter?: boolean }): Promise<GPUAdapter | null>;
}

interface Navigator {
  readonly gpu?: GPU;
  readonly deviceMemory?: number;
}

interface FileSystemReadWriteOptions {
  at?: number;
}

interface FileSystemSyncAccessHandle {
  read(buffer: ArrayBufferView | ArrayBuffer, options?: FileSystemReadWriteOptions): number;
  write(buffer: ArrayBufferView | ArrayBuffer, options?: FileSystemReadWriteOptions): number;
  truncate(newSize: number): void;
  getSize(): number;
  flush(): void;
  close(): void;
}

interface FileSystemFileHandle {
  createSyncAccessHandle?(): Promise<FileSystemSyncAccessHandle>;
}

interface FileSystemDirectoryHandle {
  entries?(): AsyncIterableIterator<[string, FileSystemHandle]>;
  values?(): AsyncIterableIterator<FileSystemHandle>;
}

interface VideoEncoderConfig {
  hevc?: { format: 'annexb' | 'hevc' };
}

interface AudioEncoderConfig {
  aac?: { format: 'aac' | 'adts' };
}

interface WebCodecsGlobals {
  VideoEncoder?: typeof VideoEncoder;
  VideoDecoder?: typeof VideoDecoder;
  VideoFrame?: typeof VideoFrame;
  EncodedVideoChunk?: typeof EncodedVideoChunk;
  AudioEncoder?: typeof AudioEncoder;
  AudioDecoder?: typeof AudioDecoder;
  AudioData?: typeof AudioData;
  EncodedAudioChunk?: typeof EncodedAudioChunk;
}
