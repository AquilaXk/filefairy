import { OcrEngineUnavailableError } from '../types';
import {
  detectLayoutOnnxInput,
  ONNX_LAYOUT_MAX_INPUT_SIZE,
  ONNX_LAYOUT_MIN_INPUT_SIZE,
  warmOnnxLayout,
  type OnnxLayoutResult,
} from './ocr-layout-onnx';
import { encodeFrame, FrameReader, MAX_PAGE_PIXELS } from './ocr-onnx-protocol';

/**
 * Sandboxed ONNX layout helper child process (`ocr-layout-onnx-helper.ts` spawns it): loads the
 * pinned `docling-layout-heron-onnx` model once, emits `ready`, reads one resized RGB page frame
 * at a time on stdin, and writes detected regions on stdout. Never sees encoded image bytes, opens
 * no network connection, and exits cleanly when stdin closes.
 *
 * Arguments: `--models=<directory>` and `--threads=<count>`.
 */

export interface OnnxLayoutRunRequest {
  type: 'run';
  id: number;
  width: number;
  height: number;
  inputWidth: number;
  inputHeight: number;
  scoreThreshold?: number;
  iouThreshold?: number;
}

export type OnnxLayoutReply =
  | { type: 'ready' }
  | { type: 'result'; id: number; result: OnnxLayoutResult }
  | { type: 'error'; id: number; kind: 'unavailable' | 'failed'; message: string };

const MAX_REPORTED_MESSAGE_CHARS = 300;
const MAX_LAYOUT_PAYLOAD_BYTES = 3 * ONNX_LAYOUT_MAX_INPUT_SIZE * ONNX_LAYOUT_MAX_INPUT_SIZE;

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function send(reply: OnnxLayoutReply): void {
  process.stdout.cork();
  for (const part of encodeFrame(reply)) process.stdout.write(part);
  process.stdout.uncork();
}

function reportable(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, MAX_REPORTED_MESSAGE_CHARS) || 'unknown error';
}

function validateLayoutRunRequest(request: OnnxLayoutRunRequest, payloadBytes: number): string | null {
  const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1;
  if (!request || request.type !== 'run' || !whole(request.id) || !whole(request.width) || !whole(request.height)) {
    return 'the layout request is malformed';
  }
  if (
    !whole(request.inputWidth) ||
    !whole(request.inputHeight) ||
    request.inputWidth < ONNX_LAYOUT_MIN_INPUT_SIZE ||
    request.inputWidth > ONNX_LAYOUT_MAX_INPUT_SIZE ||
    request.inputHeight < ONNX_LAYOUT_MIN_INPUT_SIZE ||
    request.inputHeight > ONNX_LAYOUT_MAX_INPUT_SIZE
  ) {
    return 'the layout input dimensions are out of bounds';
  }
  if (request.width * request.height > MAX_PAGE_PIXELS) return 'the page has too many pixels';
  if (payloadBytes !== 3 * request.inputWidth * request.inputHeight) return 'the layout payload does not match the input size';
  if (
    request.scoreThreshold !== undefined &&
    (typeof request.scoreThreshold !== 'number' || !Number.isFinite(request.scoreThreshold) || request.scoreThreshold < 0 || request.scoreThreshold > 1)
  ) {
    return 'the score threshold is invalid';
  }
  if (
    request.iouThreshold !== undefined &&
    (typeof request.iouThreshold !== 'number' || !Number.isFinite(request.iouThreshold) || request.iouThreshold < 0 || request.iouThreshold > 1)
  ) {
    return 'the IoU threshold is invalid';
  }
  return null;
}

const modelDir = option('models');
const threads = Number(option('threads'));

async function run(request: OnnxLayoutRunRequest, payload: Buffer): Promise<void> {
  const invalid = validateLayoutRunRequest(request, payload.length);
  if (invalid) {
    send({ type: 'error', id: Number.isInteger(request?.id) ? request.id : 0, kind: 'failed', message: invalid });
    return;
  }
  try {
    const result = await detectLayoutOnnxInput(
      {
        width: request.width,
        height: request.height,
        inputWidth: request.inputWidth,
        inputHeight: request.inputHeight,
        rgb: new Uint8Array(payload.buffer, payload.byteOffset, payload.length),
      },
      {
        modelDir,
        threads,
        scoreThreshold: request.scoreThreshold,
        iouThreshold: request.iouThreshold,
      }
    );
    send({ type: 'result', id: request.id, result });
  } catch (error) {
    send({
      type: 'error',
      id: request.id,
      kind: error instanceof OcrEngineUnavailableError ? 'unavailable' : 'failed',
      message: reportable(error),
    });
  }
}

async function main(): Promise<void> {
  if (!modelDir || !Number.isInteger(threads) || threads < 1) process.exit(2);
  await warmOnnxLayout(modelDir, threads);
  const reader = new FrameReader<OnnxLayoutRunRequest>(MAX_LAYOUT_PAYLOAD_BYTES);
  let queue: Promise<void> = Promise.resolve();
  process.stdin.on('data', (chunk: Buffer) => {
    try {
      for (const frame of reader.push(chunk)) queue = queue.then(() => run(frame.header, frame.payload));
    } catch {
      process.exit(1);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => process.exit(0));
  send({ type: 'ready' });
}

process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));
main().catch(() => process.exit(3));
