import { ONNX_RECOGNIZER_FILES, type OnnxRecognizer } from './ocr-onnx';
import type { OcrResult } from './ocr-pdf-combiner';

/**
 * The frames of the ONNX OCR helper (ocr-onnx-child.ts), spoken over its standard input and output. A frame is two 32-bit
 * big-endian lengths (header, payload), the header as JSON, and the payload bytes. The host sends one request at a time and
 * the helper answers it before it reads the next, so a frame is never interleaved with another.
 */

export const FRAME_PREFIX_BYTES = 8;
/** A reply holds the lines and words of one page (at most 2000 boxes), which is a few hundred kilobytes of JSON. */
export const MAX_HEADER_BYTES = 8 * 1024 * 1024;
/** Pixels of a page: the full-size copy (at most 16 megapixels) and the detector copy (at most 2016 x 2016), three bytes each. */
export const MAX_PAGE_PIXELS = 16_000_000;
export const MAX_DETECTOR_PIXELS = 2048 * 2048;
export const MAX_PAYLOAD_BYTES = 3 * (MAX_PAGE_PIXELS + MAX_DETECTOR_PIXELS);

export interface OnnxRunRequest {
  type: 'run';
  id: number;
  width: number;
  height: number;
  /** Pixel channel count (`1` for grayscale, `3` for RGB); omitted defaults to `3`. */
  channels?: 1 | 3;
  detector: { width: number; height: number };
  language: string;
  recognizer: OnnxRecognizer;
  recoverSpaces: boolean;
}

export type OnnxFailureKind = 'unavailable' | 'failed';

export type OnnxReply =
  | { type: 'ready' }
  | { type: 'result'; id: number; result: OcrResult }
  | { type: 'error'; id: number; kind: OnnxFailureKind; message: string };

export function encodeFrame<T extends object>(
  header: T,
  payload?: Buffer | Uint8Array | readonly Uint8Array[]
): Buffer[] {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(FRAME_PREFIX_BYTES);
  prefix.writeUInt32BE(json.length, 0);
  if (payload === undefined) {
    prefix.writeUInt32BE(0, 4);
    return [prefix, json];
  }
  if (!(payload instanceof Uint8Array)) {
    let totalPayload = 0;
    const parts: Buffer[] = [prefix, json];
    for (const part of payload) {
      totalPayload += part.byteLength;
      if (part.byteLength > 0) {
        parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part.buffer, part.byteOffset, part.byteLength));
      }
    }
    prefix.writeUInt32BE(totalPayload, 4);
    return parts;
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  prefix.writeUInt32BE(buf.byteLength, 4);
  return [prefix, json, buf];
}

export class OnnxProtocolError extends Error {}

export interface Frame<T> {
  header: T;
  payload: Buffer;
}

/** Reassembles frames from the chunks of a pipe; throws OnnxProtocolError for a length past the limits or a header that is not JSON. */
export class FrameReader<T> {
  private readonly prefix = Buffer.allocUnsafe(FRAME_PREFIX_BYTES);
  private prefixFilled = 0;
  private headerBytes = 0;
  private payloadBytes = 0;
  private body: Buffer | null = null;
  private bodyFilled = 0;

  constructor(private readonly maxPayload: number = MAX_PAYLOAD_BYTES) {}

  private decodeBody(): Frame<T> {
    const body = this.body as Buffer;
    let header: T;
    try {
      header = JSON.parse(body.toString('utf8', 0, this.headerBytes)) as T;
    } catch {
      throw new OnnxProtocolError('A frame header is not JSON.');
    }
    const payload = body.subarray(this.headerBytes, this.headerBytes + this.payloadBytes);
    this.prefixFilled = 0;
    this.headerBytes = 0;
    this.payloadBytes = 0;
    this.body = null;
    this.bodyFilled = 0;
    return { header, payload };
  }

  push(chunk: Buffer): Frame<T>[] {
    const frames: Frame<T>[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.body === null) {
        const take = Math.min(FRAME_PREFIX_BYTES - this.prefixFilled, chunk.length - offset);
        chunk.copy(this.prefix, this.prefixFilled, offset, offset + take);
        this.prefixFilled += take;
        offset += take;
        if (this.prefixFilled < FRAME_PREFIX_BYTES) break;
        const headerBytes = this.prefix.readUInt32BE(0);
        const payloadBytes = this.prefix.readUInt32BE(4);
        if (headerBytes > MAX_HEADER_BYTES || payloadBytes > this.maxPayload) {
          throw new OnnxProtocolError('A frame is longer than the protocol allows.');
        }
        this.headerBytes = headerBytes;
        this.payloadBytes = payloadBytes;
        const bodyLen = headerBytes + payloadBytes;
        // Fast path: when the whole frame sits inside the current chunk, decode directly without copying.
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

/** Whether a request names sizes the helper accepts and a payload of exactly the pixels they describe. */
export function validateRunRequest(request: OnnxRunRequest, payloadBytes: number): string | null {
  const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;
  if (request.type !== 'run' || !whole(request.id) || !whole(request.width) || !whole(request.height)) return 'the request is malformed';
  if (!request.detector || !whole(request.detector.width) || !whole(request.detector.height)) return 'the request is malformed';
  if (typeof request.language !== 'string' || request.language.length > 64 || typeof request.recoverSpaces !== 'boolean') return 'the request is malformed';
  if (!Object.hasOwn(ONNX_RECOGNIZER_FILES, request.recognizer)) return 'the request names an unknown recognizer';
  const channels = request.channels ?? 3;
  if (channels !== 1 && channels !== 3) return 'the request has an invalid channel count';
  if (request.width * request.height > MAX_PAGE_PIXELS) return 'the page has too many pixels';
  if (request.detector.width * request.detector.height > MAX_DETECTOR_PIXELS) return 'the detector input has too many pixels';
  if (payloadBytes !== channels * (request.width * request.height + request.detector.width * request.detector.height)) return 'the payload does not match the sizes';
  return null;
}
