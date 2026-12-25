import sharp from 'sharp';
import {
  encodeSharpFrame,
  executeSharpOperationInProcess,
  sanitizeHelperMessage,
  SharpFrameReader,
  validateSharpRequest,
  type SharpSandboxReply,
  type SharpSandboxRequest,
} from './sharp-sandbox-protocol';

/**
 * Sandboxed `sharp` child helper process (started by `sharp-sandbox-helper.ts`).
 *
 * Runs with a scrubbed environment (`getSanitizedEnvironment`, `MALLOC_ARENA_MAX=2`), network isolation,
 * Landlock confinement, and RSS/job-count recycling enforced by the host. Disables libvips caching so
 * native memory stays bounded across requests and exits cleanly when stdin closes.
 */

sharp.cache(false);
sharp.concurrency(1);

function send(reply: SharpSandboxReply, payload?: Buffer): void {
  process.stdout.cork();
  for (const part of encodeSharpFrame(reply, payload)) {
    process.stdout.write(part);
  }
  process.stdout.uncork();
}

async function handleRequest(request: SharpSandboxRequest, payload: Buffer): Promise<void> {
  const invalid = validateSharpRequest(request, payload.length);
  if (invalid) {
    const id = typeof request?.id === 'number' && Number.isInteger(request.id) ? request.id : 0;
    send({ type: 'error', id, kind: 'invalid-input', message: invalid });
    return;
  }
  try {
    const outcome = await executeSharpOperationInProcess(request, payload);
    if (outcome.kind === 'metadata') {
      send({ type: 'metadata', id: request.id, metadata: outcome.metadata });
    } else {
      send({ type: 'buffer', id: request.id, info: outcome.info }, outcome.data);
    }
  } catch (err) {
    const message = sanitizeHelperMessage(err instanceof Error ? err.message : String(err)) || 'sharp decode failed';
    send({ type: 'error', id: request.id, kind: 'invalid-input', message });
  }
}

function main(): void {
  const reader = new SharpFrameReader<SharpSandboxRequest>();
  let queue: Promise<void> = Promise.resolve();

  process.stdin.on('data', (chunk: Buffer) => {
    try {
      for (const frame of reader.push(chunk)) {
        queue = queue.then(() => handleRequest(frame.header, frame.payload));
      }
    } catch {
      process.exit(1);
    }
  });
  process.stdin.on('end', () => {
    queue.finally(() => process.exit(0));
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => process.exit(0));
  }
  send({ type: 'ready' });
}

process.on('uncaughtException', () => process.exit(1));
process.on('unhandledRejection', () => process.exit(1));
main();
