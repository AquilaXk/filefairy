import path from 'node:path';
import { fetchImage, overrideImageFetchEnvironment } from './html-image-fetch-core';
import {
  FRAME_PREFIX_BYTES,
  IMAGE_GATE_SOCKET_FLAG,
  ImageFetchRefusal,
  jsonFrame,
  MAX_FRAME_BYTES,
  type ImageFetchRequest,
  type ImageFetchTestRules,
} from './html-image-types';

/**
 * The fetcher child process: one per job, serving the images of the job one after another. It runs inside a network-isolated
 * sandbox (`networkIsolated: true`) with Landlock file confinement and its own resource limits. It reads length-prefixed JSON
 * requests on stdin, routes every HTTP/HTTPS hop exclusively over the host-side AF_UNIX SSRF gate named by
 * `--gate-socket`, validates the response bytes with html-image-fetch-core.ts, and writes a length-prefixed
 * JSON reply on stdout followed by the image bytes on success. It exits when the worker closes stdin or when no valid gate
 * socket flag is provided.
 */

const DEFAULT_PORTS: ReadonlySet<number> = new Set([80, 443]);
const FALLBACK_REASON = 'the image could not be loaded';

function resolveProxySocket(argv: readonly string[] = process.argv): string {
  let socketPath: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] !== IMAGE_GATE_SOCKET_FLAG) continue;
    if (socketPath !== undefined) {
      process.stderr.write(`html-image-fetch-child: duplicate ${IMAGE_GATE_SOCKET_FLAG} flag\n`);
      process.exit(1);
    }
    socketPath = argv[++i] ?? '';
  }
  if (typeof socketPath !== 'string' || socketPath.length === 0 || socketPath.includes('\0') || !path.isAbsolute(socketPath)) {
    process.stderr.write(`html-image-fetch-child: ${IMAGE_GATE_SOCKET_FLAG} must name an absolute AF_UNIX socket path\n`);
    process.exit(1);
  }
  return socketPath;
}

const PROXY_SOCKET = resolveProxySocket();

let restoreTestRules: (() => void) | undefined;

function applyTestRules(rules: ImageFetchTestRules): void {
  restoreTestRules?.();
  restoreTestRules = overrideImageFetchEnvironment({
    permitPort: (port) => rules.anyPort === true || DEFAULT_PORTS.has(port),
    ...(rules.ca ? { ca: rules.ca } : {}),
  });
}

function write(frame: Buffer): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(frame, () => resolve());
  });
}

async function answer(request: ImageFetchRequest): Promise<void> {
  try {
    if (request.testRules) {
      applyTestRules(request.testRules);
    } else if (restoreTestRules) {
      restoreTestRules();
      restoreTestRules = undefined;
    }
    const image = await fetchImage(request.url, {
      maxBytes: request.maxBytes,
      tooLargeReason: request.tooLargeReason,
      timeoutMs: request.timeoutMs,
      connectTimeoutMs: request.connectTimeoutMs,
      maxRedirects: request.maxRedirects,
      proxySocket: PROXY_SOCKET,
    });
    await write(Buffer.concat([jsonFrame({ ok: true, mime: image.mime, length: image.bytes.length }), image.bytes]));
  } catch (error) {
    const refusal = error instanceof ImageFetchRefusal ? error : undefined;
    await write(
      jsonFrame({
        ok: false,
        reason: refusal ? refusal.message : FALLBACK_REASON,
        ...(refusal?.unreachableHost === undefined ? {} : { unreachableHost: refusal.unreachableHost }),
      })
    );
  }
}

/** Serves requests one after another until the worker closes stdin. */
async function main(): Promise<void> {
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    pending = Buffer.concat([pending, chunk as Buffer]);
    while (pending.length >= FRAME_PREFIX_BYTES) {
      const length = pending.readUInt32BE(0);
      if (length > MAX_FRAME_BYTES) process.exit(1);
      if (pending.length < FRAME_PREFIX_BYTES + length) break;
      const request = JSON.parse(pending.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + length).toString('utf8')) as ImageFetchRequest;
      pending = pending.subarray(FRAME_PREFIX_BYTES + length);
      await answer(request);
    }
  }
}

void main();
