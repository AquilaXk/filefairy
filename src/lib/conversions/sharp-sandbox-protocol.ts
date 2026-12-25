import sharp, {
  type AvifOptions,
  type GifOptions,
  type JpegOptions,
  type Metadata,
  type PngOptions,
  type Sharp,
  type SharpOptions,
  type TiffOptions,
  type WebpOptions,
} from 'sharp';
import { ConversionFailedError } from '../types';

/**
 * Binary framing and shared operation execution for the sandboxed `sharp` child helper
 * (`sharp-sandbox-child.ts` <-> `sharp-sandbox-helper.ts`).
 *
 * Frame layout: `[u32be headerLen][u32be payloadLen][utf8 JSON header][raw payload bytes]`.
 */

export const SHARP_FRAME_PREFIX_BYTES = 8;
export const SHARP_MAX_HEADER_BYTES = 2 * 1024 * 1024;
export const SHARP_MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
export const SHARP_MAX_REPORTED_MESSAGE_CHARS = 300;
const MAX_DIMENSION = 65_535;
const MAX_CHANNELS = 16;

export interface SharpInputOptions {
  failOn?: 'none' | 'truncated' | 'error' | 'warning';
  limitInputPixels?: number | boolean;
  pages?: number;
  page?: number;
  density?: number;
  sequentialRead?: boolean;
  animated?: boolean;
}

export interface SharpResizeSpec {
  width?: number;
  height?: number;
  fit?: 'cover' | 'contain' | 'fill' | 'inside' | 'outside';
  kernel?: 'nearest' | 'cubic' | 'mitchell' | 'lanczos2' | 'lanczos3' | 'mks2021';
  withoutEnlargement?: boolean;
  background?: string;
}

export type SharpTargetFormat = 'png' | 'jpeg' | 'webp' | 'avif' | 'tiff' | 'gif' | 'raw';

export interface SharpTranscodeSpec {
  format: SharpTargetFormat;
  formatOptions?: Record<string, number | string | boolean>;
  rotate?: boolean | number;
  resize?: SharpResizeSpec;
  flatten?: boolean | string;
  toColorspace?: 'srgb' | 'b-w' | 'cmyk' | 'rgb16' | 'lab';
  ensureAlpha?: boolean;
  removeAlpha?: boolean;
  keepMetadata?: boolean;
}

export type SharpSandboxRequest =
  | { type: 'metadata'; id: number; inputOptions?: SharpInputOptions }
  | { type: 'decodeRaw'; id: number; inputOptions?: SharpInputOptions; ensureAlpha?: boolean; toSrgb?: boolean }
  | { type: 'transcode'; id: number; inputOptions?: SharpInputOptions; transcode: SharpTranscodeSpec };

export interface SharpMetadataResult {
  format?: string;
  width?: number;
  height?: number;
  space?: string;
  channels?: number;
  depth?: string;
  density?: number;
  hasAlpha?: boolean;
  hasProfile?: boolean;
  orientation?: number;
  pages?: number;
  pageHeight?: number;
  loop?: number;
  delay?: number[];
  isProgressive?: boolean;
  chromaSubsampling?: string;
  size?: number;
}

export interface SharpOutputInfo {
  format: string;
  width: number;
  height: number;
  channels: number;
  premultiplied?: boolean;
  size: number;
}

export type SharpSandboxFailureKind = 'invalid-input' | 'failed';

export type SharpSandboxReply =
  | { type: 'ready' }
  | { type: 'metadata'; id: number; metadata: SharpMetadataResult }
  | { type: 'buffer'; id: number; info: SharpOutputInfo }
  | { type: 'error'; id: number; kind: SharpSandboxFailureKind; message: string };

export class SharpProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SharpProtocolError';
  }
}

export interface SharpFrame<T> {
  header: T;
  payload: Buffer;
}

export function encodeSharpFrame<T extends object>(header: T, payload?: Buffer | Uint8Array): Buffer[] {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(SHARP_FRAME_PREFIX_BYTES);
  prefix.writeUInt32BE(json.length, 0);
  if (!payload || payload.byteLength === 0) {
    prefix.writeUInt32BE(0, 4);
    return [prefix, json];
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  prefix.writeUInt32BE(buf.byteLength, 4);
  return [prefix, json, buf];
}

/** Reassembles length-prefixed frames from a byte stream with strict header/payload caps. */
export class SharpFrameReader<T> {
  private readonly prefix = Buffer.allocUnsafe(SHARP_FRAME_PREFIX_BYTES);
  private prefixFilled = 0;
  private headerBytes = 0;
  private payloadBytes = 0;
  private body: Buffer | null = null;
  private bodyFilled = 0;

  constructor(private readonly maxPayload: number = SHARP_MAX_PAYLOAD_BYTES) {}

  private decodeBody(): SharpFrame<T> {
    const body = this.body as Buffer;
    let header: T;
    try {
      header = JSON.parse(body.toString('utf8', 0, this.headerBytes)) as T;
    } catch {
      throw new SharpProtocolError('Sharp helper frame header is not valid JSON.');
    }
    const payload = Buffer.from(body.subarray(this.headerBytes, this.headerBytes + this.payloadBytes));
    this.prefixFilled = 0;
    this.headerBytes = 0;
    this.payloadBytes = 0;
    this.body = null;
    this.bodyFilled = 0;
    return { header, payload };
  }

  push(chunk: Buffer): SharpFrame<T>[] {
    const frames: SharpFrame<T>[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.body === null) {
        const take = Math.min(SHARP_FRAME_PREFIX_BYTES - this.prefixFilled, chunk.length - offset);
        chunk.copy(this.prefix, this.prefixFilled, offset, offset + take);
        this.prefixFilled += take;
        offset += take;
        if (this.prefixFilled < SHARP_FRAME_PREFIX_BYTES) break;
        const headerBytes = this.prefix.readUInt32BE(0);
        const payloadBytes = this.prefix.readUInt32BE(4);
        if (headerBytes > SHARP_MAX_HEADER_BYTES || payloadBytes > this.maxPayload) {
          throw new SharpProtocolError('Sharp helper frame exceeds maximum protocol length.');
        }
        this.headerBytes = headerBytes;
        this.payloadBytes = payloadBytes;
        const bodyLen = headerBytes + payloadBytes;
        if (chunk.length - offset >= bodyLen) {
          this.body = chunk.subarray(offset, offset + bodyLen);
          offset += bodyLen;
          frames.push(this.decodeBody());
          continue;
        }
        this.body = Buffer.allocUnsafe(bodyLen);
        this.bodyFilled = 0;
      }
      const need = this.body.length - this.bodyFilled;
      const take = Math.min(need, chunk.length - offset);
      chunk.copy(this.body, this.bodyFilled, offset, offset + take);
      this.bodyFilled += take;
      offset += take;
      if (this.bodyFilled === this.body.length) {
        frames.push(this.decodeBody());
      }
    }
    return frames;
  }
}

export function sanitizeHelperMessage(text: string): string {
  return text.replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SHARP_MAX_REPORTED_MESSAGE_CHARS);
}

const VALID_TARGET_FORMATS: ReadonlySet<string> = new Set(['png', 'jpeg', 'webp', 'avif', 'tiff', 'gif', 'raw']);

export function validateSharpRequest(request: unknown, payloadLength: number): string | null {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return 'request must be a JSON object';
  }
  const req = request as Partial<SharpSandboxRequest>;
  if (typeof req.id !== 'number' || !Number.isInteger(req.id) || req.id < 1) {
    return 'request id must be a positive integer';
  }
  if (payloadLength < 1 || payloadLength > SHARP_MAX_PAYLOAD_BYTES) {
    return 'payload length is out of bounds';
  }
  if (req.type === 'metadata' || req.type === 'decodeRaw') {
    return null;
  }
  if (req.type === 'transcode') {
    const spec = (req as { transcode?: SharpTranscodeSpec }).transcode;
    if (!spec || typeof spec !== 'object' || !VALID_TARGET_FORMATS.has(spec.format)) {
      return 'transcode format is invalid';
    }
    return null;
  }
  return 'unknown request type';
}

function buildSharpInstance(input: Buffer, inputOptions?: SharpInputOptions): Sharp {
  const opts: SharpOptions = {};
  if (inputOptions?.failOn !== undefined) opts.failOn = inputOptions.failOn;
  if (inputOptions?.limitInputPixels !== undefined) opts.limitInputPixels = inputOptions.limitInputPixels;
  if (inputOptions?.pages !== undefined) opts.pages = inputOptions.pages;
  if (inputOptions?.page !== undefined) opts.page = inputOptions.page;
  if (inputOptions?.density !== undefined) opts.density = inputOptions.density;
  if (inputOptions?.sequentialRead !== undefined) opts.sequentialRead = inputOptions.sequentialRead;
  if (inputOptions?.animated !== undefined) opts.animated = inputOptions.animated;
  return sharp(input, opts);
}

function applyTranscodeTransforms(pipeline: Sharp, spec: SharpTranscodeSpec): Sharp {
  if (spec.rotate === true) {
    pipeline = pipeline.rotate();
  } else if (typeof spec.rotate === 'number' && Number.isFinite(spec.rotate)) {
    pipeline = pipeline.rotate(spec.rotate);
  }
  if (spec.resize) {
    pipeline = pipeline.resize({
      width: spec.resize.width,
      height: spec.resize.height,
      fit: spec.resize.fit,
      kernel: spec.resize.kernel,
      withoutEnlargement: spec.resize.withoutEnlargement,
      background: spec.resize.background,
    });
  }
  if (spec.flatten === true) {
    pipeline = pipeline.flatten();
  } else if (typeof spec.flatten === 'string') {
    pipeline = pipeline.flatten({ background: spec.flatten });
  }
  if (spec.toColorspace) {
    pipeline = pipeline.toColorspace(spec.toColorspace);
  }
  if (spec.ensureAlpha) {
    pipeline = pipeline.ensureAlpha();
  }
  if (spec.removeAlpha) {
    pipeline = pipeline.removeAlpha();
  }
  if (spec.keepMetadata) {
    pipeline = pipeline.keepMetadata();
  }
  return pipeline;
}

function applyTargetFormat(pipeline: Sharp, spec: SharpTranscodeSpec): Sharp {
  const opts = spec.formatOptions ?? {};
  switch (spec.format) {
    case 'png':
      return pipeline.png(opts as PngOptions);
    case 'jpeg':
      return pipeline.jpeg(opts as JpegOptions);
    case 'webp':
      return pipeline.webp(opts as WebpOptions);
    case 'avif':
      return pipeline.avif(opts as AvifOptions);
    case 'tiff':
      return pipeline.tiff(opts as TiffOptions);
    case 'gif':
      return pipeline.gif(opts as GifOptions);
    case 'raw':
      return pipeline.raw();
  }
}

export function extractSafeMetadata(raw: Metadata): SharpMetadataResult {
  const result: SharpMetadataResult = {};
  if (typeof raw.format === 'string') result.format = raw.format;
  if (typeof raw.width === 'number') result.width = raw.width;
  if (typeof raw.height === 'number') result.height = raw.height;
  if (typeof raw.space === 'string') result.space = raw.space;
  if (typeof raw.channels === 'number') result.channels = raw.channels;
  if (typeof raw.depth === 'string') result.depth = raw.depth;
  if (typeof raw.density === 'number') result.density = raw.density;
  if (typeof raw.hasAlpha === 'boolean') result.hasAlpha = raw.hasAlpha;
  if (typeof raw.hasProfile === 'boolean') result.hasProfile = raw.hasProfile;
  if (typeof raw.orientation === 'number') result.orientation = raw.orientation;
  if (typeof raw.pages === 'number') result.pages = raw.pages;
  if (typeof raw.pageHeight === 'number') result.pageHeight = raw.pageHeight;
  if (typeof raw.loop === 'number') result.loop = raw.loop;
  if (Array.isArray(raw.delay)) result.delay = raw.delay.filter((d: unknown): d is number => typeof d === 'number' && Number.isFinite(d));
  if (typeof raw.isProgressive === 'boolean') result.isProgressive = raw.isProgressive;
  if (typeof raw.chromaSubsampling === 'string') result.chromaSubsampling = raw.chromaSubsampling;
  if (typeof raw.size === 'number') result.size = raw.size;
  return result;
}

export type SharpExecutionOutcome =
  | { kind: 'metadata'; metadata: SharpMetadataResult }
  | { kind: 'buffer'; data: Buffer; info: SharpOutputInfo };

/** Executes one validated sharp request directly in-process (shared by child process and in-process fallback). */
export async function executeSharpOperationInProcess(
  request: SharpSandboxRequest,
  inputBuffer: Buffer
): Promise<SharpExecutionOutcome> {
  const invalid = validateSharpRequest(request, inputBuffer.length);
  if (invalid) {
    throw new ConversionFailedError(`Invalid sharp request: ${invalid}`);
  }
  const pipeline = buildSharpInstance(inputBuffer, request.inputOptions);
  if (request.type === 'metadata') {
    const meta = await pipeline.metadata();
    return { kind: 'metadata', metadata: extractSafeMetadata(meta) };
  }
  if (request.type === 'decodeRaw') {
    let rawPipe = pipeline;
    if (request.toSrgb !== false) rawPipe = rawPipe.toColorspace('srgb');
    if (request.ensureAlpha) rawPipe = rawPipe.ensureAlpha();
    const { data, info } = await rawPipe.raw().toBuffer({ resolveWithObject: true });
    return {
      kind: 'buffer',
      data,
      info: {
        format: info.format,
        width: info.width,
        height: info.height,
        channels: info.channels,
        premultiplied: info.premultiplied,
        size: info.size,
      },
    };
  }
  const transformed = applyTargetFormat(applyTranscodeTransforms(pipeline, request.transcode), request.transcode);
  const { data, info } = await transformed.toBuffer({ resolveWithObject: true });
  return {
    kind: 'buffer',
    data,
    info: {
      format: info.format,
      width: info.width,
      height: info.height,
      channels: info.channels,
      premultiplied: info.premultiplied,
      size: info.size,
    },
  };
}

function checkedBoundedInt(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function checkedShortString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 32 ? value : undefined;
}

function checkedNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function applyOptionalMetadataFields(obj: Record<string, unknown>, safe: SharpMetadataResult): void {
  const space = checkedShortString(obj.space);
  if (space !== undefined) safe.space = space;
  const depth = checkedShortString(obj.depth);
  if (depth !== undefined) safe.depth = depth;
  const chroma = checkedShortString(obj.chromaSubsampling);
  if (chroma !== undefined) safe.chromaSubsampling = chroma;
  if (typeof obj.density === 'number' && Number.isFinite(obj.density) && obj.density >= 0) safe.density = obj.density;
  if (typeof obj.hasAlpha === 'boolean') safe.hasAlpha = obj.hasAlpha;
  if (typeof obj.hasProfile === 'boolean') safe.hasProfile = obj.hasProfile;
  if (typeof obj.isProgressive === 'boolean') safe.isProgressive = obj.isProgressive;
  if (typeof obj.orientation === 'number' && Number.isInteger(obj.orientation)) safe.orientation = obj.orientation;
  const pages = checkedNonNegativeInt(obj.pages);
  if (pages !== undefined) safe.pages = pages;
  const pageHeight = checkedNonNegativeInt(obj.pageHeight);
  if (pageHeight !== undefined) safe.pageHeight = pageHeight;
  const loop = checkedNonNegativeInt(obj.loop);
  if (loop !== undefined) safe.loop = loop;
  const size = checkedNonNegativeInt(obj.size);
  if (size !== undefined) safe.size = size;
  if (Array.isArray(obj.delay) && obj.delay.every((d) => typeof d === 'number' && Number.isFinite(d))) safe.delay = obj.delay;
}

/** Validates an untrusted metadata object returned by the child process. */
export function checkedMetadataReply(raw: unknown): SharpMetadataResult | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const safe: SharpMetadataResult = {};
  if (obj.format !== undefined) {
    const format = checkedShortString(obj.format);
    if (format === undefined) return null;
    safe.format = format;
  }
  if (obj.width !== undefined) {
    const width = checkedBoundedInt(obj.width, 0, MAX_DIMENSION);
    if (width === null) return null;
    safe.width = width;
  }
  if (obj.height !== undefined) {
    const height = checkedBoundedInt(obj.height, 0, MAX_DIMENSION);
    if (height === null) return null;
    safe.height = height;
  }
  if (obj.channels !== undefined) {
    const channels = checkedBoundedInt(obj.channels, 1, MAX_CHANNELS);
    if (channels === null) return null;
    safe.channels = channels;
  }
  applyOptionalMetadataFields(obj, safe);
  return safe;
}

/** Validates an untrusted buffer output info header returned by the child process. */
export function checkedOutputInfo(raw: unknown, payloadLength: number): SharpOutputInfo | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.format !== 'string' || obj.format.length === 0 || obj.format.length > 32) return null;
  if (typeof obj.width !== 'number' || !Number.isInteger(obj.width) || obj.width < 1 || obj.width > MAX_DIMENSION) return null;
  if (typeof obj.height !== 'number' || !Number.isInteger(obj.height) || obj.height < 1 || obj.height > MAX_DIMENSION) return null;
  if (typeof obj.channels !== 'number' || !Number.isInteger(obj.channels) || obj.channels < 1 || obj.channels > MAX_CHANNELS) return null;
  if (typeof obj.size !== 'number' || !Number.isInteger(obj.size) || obj.size !== payloadLength) return null;
  const info: SharpOutputInfo = {
    format: obj.format,
    width: obj.width,
    height: obj.height,
    channels: obj.channels,
    size: obj.size,
  };
  if (typeof obj.premultiplied === 'boolean') info.premultiplied = obj.premultiplied;
  return info;
}
