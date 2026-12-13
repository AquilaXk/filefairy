import { sanitizeNodeOutputFilename } from '@/lib/queue/graph/node-jobs';
import { getMaxInMemoryBytes } from '@/lib/storage/errors';
import type { GraphValidationErrorDetail } from './graph';

/** Hard per-node ceiling for inline `import.base64` decoded payloads and `import.raw` UTF-8 text (10 MiB). */
export const MAX_INLINE_IMPORT_BYTES = 10 * 1024 * 1024;

export type InlineImportOp = 'import.base64' | 'import.raw';

const INLINE_RAW_PREVIEW_BYTES = 0;
void INLINE_RAW_PREVIEW_BYTES;

export function isInlineImportOp(op: unknown): op is InlineImportOp {
  return op === 'import.base64' || op === 'import.raw';
}

export function inlineImportByteLimit(): number {
  return Math.min(MAX_INLINE_IMPORT_BYTES, getMaxInMemoryBytes());
}

/** Short summary shown in logs and status responses so raw inline file contents are never echoed. */
export function summarizeInlinePayload(op: InlineImportOp, file: unknown): string {
  const kind = op === 'import.base64' ? 'base64' : 'raw';
  if (typeof file === 'string') {
    return `[redacted inline ${kind} payload, ${file.length} chars]`;
  }
  return `[redacted inline ${kind} payload]`;
}

function base64CharIndex(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
}

function hasValidBase64SyntaxAndPadding(raw: string): { valid: boolean; paddingBytes: number } {
  const len = raw.length;
  if (len === 0 || len % 4 !== 0) return { valid: false, paddingBytes: 0 };

  let paddingBytes = 0;
  if (raw.charCodeAt(len - 1) === 61) {
    paddingBytes = raw.charCodeAt(len - 2) === 61 ? 2 : 1;
  }

  const dataEnd = len - paddingBytes;
  for (let i = 0; i < dataEnd; i++) {
    if (base64CharIndex(raw.charCodeAt(i)) < 0) {
      return { valid: false, paddingBytes: 0 };
    }
  }

  if (paddingBytes === 2) {
    const idx = base64CharIndex(raw.charCodeAt(len - 3));
    if (idx < 0 || (idx & 0x0f) !== 0) return { valid: false, paddingBytes: 0 };
  } else if (paddingBytes === 1) {
    const idx = base64CharIndex(raw.charCodeAt(len - 2));
    if (idx < 0 || (idx & 0x03) !== 0) return { valid: false, paddingBytes: 0 };
  }

  return { valid: true, paddingBytes };
}

export type InlinePayloadCheckResult =
  | { ok: true; byteLength: number }
  | { ok: false; code: 'MISSING_TASK_FIELD' | 'INVALID_NODE_OPTIONS' | 'INLINE_IMPORT_TOO_LARGE'; message: string };

export function checkBase64PayloadBounds(
  nodeId: string,
  raw: unknown,
  maxBytes = inlineImportByteLimit()
): InlinePayloadCheckResult {
  if (raw === undefined || raw === null || raw === '') {
    return {
      ok: false,
      code: 'MISSING_TASK_FIELD',
      message: `Node "${nodeId}" (import.base64) requires a non-empty string "file".`,
    };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_NODE_OPTIONS',
      message: `Node "${nodeId}" (import.base64) "file" must be a base64-encoded string.`,
    };
  }
  const maxEncodedChars = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxEncodedChars) {
    return {
      ok: false,
      code: 'INLINE_IMPORT_TOO_LARGE',
      message: `Node "${nodeId}" (import.base64) decoded payload exceeds the ${maxBytes} byte inline limit.`,
    };
  }
  const syntax = hasValidBase64SyntaxAndPadding(raw);
  if (!syntax.valid) {
    return {
      ok: false,
      code: 'INVALID_NODE_OPTIONS',
      message: `Node "${nodeId}" (import.base64) "file" must be valid strict RFC 4648 base64 with no whitespace or invalid characters.`,
    };
  }
  const decodedBytes = (raw.length / 4) * 3 - syntax.paddingBytes;
  if (decodedBytes < 1) {
    return {
      ok: false,
      code: 'MISSING_TASK_FIELD',
      message: `Node "${nodeId}" (import.base64) decoded payload must not be empty.`,
    };
  }
  if (decodedBytes > maxBytes) {
    return {
      ok: false,
      code: 'INLINE_IMPORT_TOO_LARGE',
      message: `Node "${nodeId}" (import.base64) decoded payload (${decodedBytes} bytes) exceeds the ${maxBytes} byte inline limit.`,
    };
  }
  return { ok: true, byteLength: decodedBytes };
}

export function checkRawPayloadBounds(
  nodeId: string,
  raw: unknown,
  maxBytes = inlineImportByteLimit()
): InlinePayloadCheckResult {
  if (raw === undefined || raw === null || raw === '') {
    return {
      ok: false,
      code: 'MISSING_TASK_FIELD',
      message: `Node "${nodeId}" (import.raw) requires a non-empty string "file".`,
    };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_NODE_OPTIONS',
      message: `Node "${nodeId}" (import.raw) "file" must be a UTF-8 string.`,
    };
  }
  if (raw.length > maxBytes) {
    return {
      ok: false,
      code: 'INLINE_IMPORT_TOO_LARGE',
      message: `Node "${nodeId}" (import.raw) payload exceeds the ${maxBytes} byte inline limit.`,
    };
  }
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength < 1) {
    return {
      ok: false,
      code: 'MISSING_TASK_FIELD',
      message: `Node "${nodeId}" (import.raw) payload must not be empty.`,
    };
  }
  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: 'INLINE_IMPORT_TOO_LARGE',
      message: `Node "${nodeId}" (import.raw) payload (${byteLength} bytes) exceeds the ${maxBytes} byte inline limit.`,
    };
  }
  return { ok: true, byteLength };
}

export function sanitizeInlineImportFilename(
  nodeId: string,
  op: InlineImportOp,
  rawFilename: unknown
): { ok: true; filename: string } | { ok: false; code: 'MISSING_TASK_FIELD' | 'INVALID_NODE_OPTIONS'; message: string } {
  if (rawFilename === undefined || rawFilename === null || (typeof rawFilename === 'string' && rawFilename.trim() === '')) {
    return {
      ok: false,
      code: 'MISSING_TASK_FIELD',
      message: `Node "${nodeId}" (${op}) requires a non-empty "filename".`,
    };
  }
  if (typeof rawFilename !== 'string' || rawFilename.length > 255 || /[\x00-\x1f\x7f]/.test(rawFilename)) {
    return {
      ok: false,
      code: 'INVALID_NODE_OPTIONS',
      message: `Node "${nodeId}" (${op}) "filename" must be at most 255 characters and contain no control characters.`,
    };
  }
  const sanitized = sanitizeNodeOutputFilename(rawFilename, '');
  if (!sanitized) {
    return {
      ok: false,
      code: 'INVALID_NODE_OPTIONS',
      message: `Node "${nodeId}" (${op}) "filename" must contain a valid basename.`,
    };
  }
  return { ok: true, filename: sanitized };
}

export function validateInlineImportFields(
  nodeId: string,
  op: InlineImportOp,
  node: { file?: unknown; filename?: unknown },
  pathPrefix: 'nodes' | 'tasks' = 'nodes'
): { errors: GraphValidationErrorDetail[]; sanitizedFilename?: string } {
  const errors: GraphValidationErrorDetail[] = [];
  const prefix = `${pathPrefix}.${nodeId}`;
  const fnResult = sanitizeInlineImportFilename(nodeId, op, node.filename);
  if (!fnResult.ok) {
    errors.push({ path: `${prefix}.filename`, code: fnResult.code, message: fnResult.message });
  }
  const payloadResult = op === 'import.base64' ? checkBase64PayloadBounds(nodeId, node.file) : checkRawPayloadBounds(nodeId, node.file);
  if (!payloadResult.ok) {
    errors.push({ path: `${prefix}.file`, code: payloadResult.code, message: payloadResult.message });
  }
  return { errors, sanitizedFilename: fnResult.ok ? fnResult.filename : undefined };
}

export function decodeInlineImportBuffer(
  nodeId: string,
  op: InlineImportOp,
  file: unknown
): Buffer {
  const limit = inlineImportByteLimit();
  if (op === 'import.base64') {
    const checked = checkBase64PayloadBounds(nodeId, file, limit);
    if (!checked.ok) {
      throw new Error(checked.message);
    }
    const buffer = Buffer.from(file as string, 'base64');
    if (buffer.length < 1 || buffer.length > limit) {
      throw new Error(`Node "${nodeId}" (import.base64) decoded payload size (${buffer.length} bytes) is outside allowed bounds (1..${limit}).`);
    }
    return buffer;
  }
  const checked = checkRawPayloadBounds(nodeId, file, limit);
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  const buffer = Buffer.from(file as string, 'utf8');
  if (buffer.length < 1 || buffer.length > limit) {
    throw new Error(`Node "${nodeId}" (import.raw) payload size (${buffer.length} bytes) is outside allowed bounds (1..${limit}).`);
  }
  return buffer;
}
