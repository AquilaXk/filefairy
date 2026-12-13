import { redactForOutput } from '../../security/redact';
import { inspectCustomHeaders } from '../../security/http-headers';
import {
  MAX_SEALED_PLAINTEXT_BYTES,
  MAX_SIGN_SEALED_PLAINTEXT_BYTES,
  SecretSealError,
  sealJobSecret,
  unsealJobSecret,
} from '../../security/job-secret-seal';
import { ConversionFailedError } from '../../types';
import { STORAGE_EXPORT_OPERATIONS, STORAGE_IMPORT_OPERATIONS } from '../../jobs/graph-operations';
import { SIGN_SECRET_KEYS, sealPasswordOption } from '../option-secrets';
import type { GraphNode } from './types';

/** Operations whose `url` and `headers` are bearer secrets (of customer storage, or the token in the address of a page to capture). */
const SECRET_URL_OPERATIONS: ReadonlySet<string> = new Set(['import.url', 'export.url', 'capture.website']);
/** Operations whose inline `credentials` are bearer secrets of the customer's store. */
function hasInlineCredentialsOperation(op: unknown): boolean {
  return typeof op === 'string' && (STORAGE_IMPORT_OPERATIONS.has(op) || STORAGE_EXPORT_OPERATIONS.has(op));
}

/** Longest URL a sealed node may carry, in characters. */
export const MAX_SEALED_URL_CHARS = 8192;
/** Most request headers a sealed node may carry. */
export const MAX_SEALED_HEADERS = 64;
/** Longest header name and header value a sealed node may carry, in characters. */
export const MAX_SEALED_HEADER_NAME_CHARS = 256;
export const MAX_SEALED_HEADER_VALUE_CHARS = 8192;
/** Longest header name echoed in a problem path. */
const MAX_REPORTED_HEADER_NAME_CHARS = 48;

export interface UrlNodeSecrets {
  url: string;
  headers?: Record<string, string>;
}

type UrlNodeFields = { op: string; url?: unknown; headers?: unknown; sealed?: unknown };

/**
 * Replaces the plaintext `url` and `headers` of an import.url or export.url node by one sealed
 * blob bound to `jobId`. Other nodes, and nodes without plaintext secrets, are returned as they are.
 */
export function sealGraphNode<N extends GraphNode>(node: N, jobId: string): N {
  const withSealedPasswords = sealNodePasswords(node, jobId);
  const fields = withSealedPasswords as unknown as UrlNodeFields;
  if (hasInlineCredentialsOperation(fields.op)) {
    return sealInlineCredentials(withSealedPasswords, jobId);
  }
  if (!SECRET_URL_OPERATIONS.has(fields.op) || (fields.url === undefined && fields.headers === undefined)) {
    return withSealedPasswords;
  }
  node = withSealedPasswords;
  const { url, headers, ...rest } = node as unknown as UrlNodeFields & Record<string, unknown>;
  const payload: Record<string, unknown> = { url };
  if (headers !== undefined) {
    payload.headers = headers;
  }
  return { ...rest, sealed: sealJobSecret(JSON.stringify(payload), jobId) } as unknown as N;
}

/** The node with its inline `credentials` replaced by one sealed blob bound to `jobId`; a node that names a saved credential is returned as it is. */
function sealInlineCredentials<N extends GraphNode>(node: N, jobId: string): N {
  const { credentials, ...rest } = node as unknown as { credentials?: unknown } & Record<string, unknown>;
  if (credentials === undefined) return node;
  return { ...rest, sealed: sealJobSecret(JSON.stringify({ credentials }), jobId) } as unknown as N;
}

/**
 * Opens the inline credentials of a customer-storage node inside the worker, at the point of use: undefined for a node that names
 * a saved credential. A node that still carries plaintext credentials is refused, and an unsealing failure throws a
 * SecretSealError; neither falls back to the plaintext.
 */
export function openStorageNodeCredentials(node: object, jobId: string): Record<string, unknown> | undefined {
  const fields = node as { credentials?: unknown; sealed?: unknown };
  if (fields.credentials !== undefined) {
    throw new SecretSealError('UNSEALED_SECRET', '[JobSecretSeal] Refusing a node whose credentials are not sealed.');
  }
  if (fields.sealed === undefined) return undefined;
  if (typeof fields.sealed !== 'string') throw malformedPayload();
  let payload: unknown;
  try {
    payload = JSON.parse(unsealJobSecret(fields.sealed, jobId));
  } catch (err) {
    throw err instanceof SecretSealError ? err : malformedPayload();
  }
  const credentials = (payload as { credentials?: unknown } | null)?.credentials;
  if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials)) throw malformedPayload();
  return credentials as Record<string, unknown>;
}

/** The node with the open passwords of its options (`password`, `passwords`) sealed; a node without any is returned as is. */
function sealNodePasswords<N extends GraphNode>(node: N, jobId: string): N {
  const options = (node as { options?: unknown }).options;
  const sealed = sealPasswordOption(options, jobId);
  return sealed === options ? node : ({ ...node, options: sealed } as N);
}

/**
 * Display-only task records are never executed, so they are stored masked rather than sealed:
 * nothing needs their plaintext.
 */
export function maskTaskRecords(tasks: unknown[] | undefined): unknown[] | undefined {
  return tasks === undefined ? undefined : redactForOutput(tasks);
}

function malformedPayload(): SecretSealError {
  return new SecretSealError('MALFORMED_BLOB', '[JobSecretSeal] Sealed node payload is malformed.');
}

function parseHeaders(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const issues = inspectCustomHeaders(raw, {
    maxHeaders: MAX_SEALED_HEADERS,
    maxNameChars: MAX_SEALED_HEADER_NAME_CHARS,
    maxValueChars: MAX_SEALED_HEADER_VALUE_CHARS,
  });
  if (issues.length > 0) {
    throw malformedPayload();
  }
  return Object.fromEntries(Object.entries(raw as Record<string, string>));
}

/**
 * Opens the secrets of an import.url or export.url node inside the worker, at the point of use.
 * A node that still carries plaintext is refused, and an unsealing failure throws a SecretSealError;
 * neither falls back to the plaintext.
 */
export function openUrlNodeSecrets(node: object, jobId: string): UrlNodeSecrets {
  const fields = node as UrlNodeFields;
  if (fields.url !== undefined || fields.headers !== undefined) {
    throw new SecretSealError('UNSEALED_SECRET', '[JobSecretSeal] Refusing a node whose URL or headers are not sealed.');
  }
  if (typeof fields.sealed !== 'string') {
    throw new ConversionFailedError(`Node (${fields.op}) has no url`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(unsealJobSecret(fields.sealed, jobId));
  } catch (err) {
    throw err instanceof SecretSealError ? err : malformedPayload();
  }
  const { url, headers } = (payload ?? {}) as { url?: unknown; headers?: unknown };
  if (typeof url !== 'string' || url.length === 0) {
    throw malformedPayload();
  }
  return { url, headers: parseHeaders(headers) };
}

export interface SealedSecretProblem {
  /** Where the problem is, relative to the node: `url`, `headers`, `headers.<name>`, or empty for the whole node. */
  path: string;
  /** What is wrong, without repeating any secret. */
  reason: string;
}

/**
 * The reasons a node's URL and headers cannot be sealed, found before anything is stored: a URL or
 * header beyond its limit, too many headers, values that are not strings, or a combined payload
 * beyond what one sealed blob holds. Nodes without secrets have no problems.
 */
export function findSealedSecretProblems(node: unknown): SealedSecretProblem[] {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const fields = node as { op?: unknown; operation?: unknown; url?: unknown; headers?: unknown; credentials?: unknown; options?: unknown };
  const operation = typeof fields.op === 'string' ? fields.op : fields.operation;
  if (typeof operation === 'string' && operation.replace('/', '.') === 'pdf.sign') {
    return signCredentialProblems(fields.options);
  }
  if (typeof operation === 'string' && hasInlineCredentialsOperation(operation.replace('/', '.'))) {
    return credentialsProblems(fields.credentials);
  }
  if (typeof operation !== 'string' || !SECRET_URL_OPERATIONS.has(operation.replace('/', '.'))) {
    return [];
  }
  const problems: SealedSecretProblem[] = [];
  if (fields.url !== undefined) {
    if (typeof fields.url !== 'string') {
      problems.push({ path: 'url', reason: 'url must be a string' });
    } else if (fields.url.length > MAX_SEALED_URL_CHARS) {
      problems.push({ path: 'url', reason: `url is longer than ${MAX_SEALED_URL_CHARS} characters` });
    }
  }
  if (fields.headers !== undefined) {
    problems.push(...headerProblems(fields.headers));
  }
  if (problems.length === 0 && fields.url !== undefined) {
    const payloadBytes = Buffer.byteLength(JSON.stringify({ url: fields.url, headers: fields.headers }), 'utf8');
    if (payloadBytes > MAX_SEALED_PLAINTEXT_BYTES) {
      problems.push({ path: '', reason: `url and headers together are larger than ${MAX_SEALED_PLAINTEXT_BYTES} bytes` });
    }
  }
  return problems;
}

/** The reasons the inline credentials of a customer-storage node cannot be sealed: not an object, or larger than one sealed blob holds. */
function credentialsProblems(credentials: unknown): SealedSecretProblem[] {
  if (credentials === undefined) return [];
  if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials)) {
    return [{ path: 'credentials', reason: 'credentials must be an object' }];
  }
  if (Buffer.byteLength(JSON.stringify({ credentials }), 'utf8') > MAX_SEALED_PLAINTEXT_BYTES) {
    return [{ path: 'credentials', reason: `credentials are larger than ${MAX_SEALED_PLAINTEXT_BYTES} bytes` }];
  }
  return [];
}

function signCredentialProblems(options: unknown): SealedSecretProblem[] {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return [];
  const holders: Array<{ path: string; obj: Record<string, unknown> }> = [
    { path: 'options', obj: options as Record<string, unknown> },
  ];
  const nested = (options as Record<string, unknown>).sign;
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
    holders.push({ path: 'options.sign', obj: nested as Record<string, unknown> });
  }
  const problems: SealedSecretProblem[] = [];
  for (const { path: holderPath, obj } of holders) {
    const secrets: Record<string, unknown> = {};
    let hasAny = false;
    for (const key of SIGN_SECRET_KEYS) {
      if (key in obj && obj[key] !== undefined) {
        secrets[key] = obj[key];
        hasAny = true;
      }
    }
    if (hasAny && Buffer.byteLength(JSON.stringify(secrets), 'utf8') > MAX_SIGN_SEALED_PLAINTEXT_BYTES) {
      problems.push({
        path: holderPath,
        reason: `signing credentials are larger than ${MAX_SIGN_SEALED_PLAINTEXT_BYTES} bytes`,
      });
    }
  }
  return problems;
}

function headerProblems(headers: unknown): SealedSecretProblem[] {
  return inspectCustomHeaders(headers, {
    maxHeaders: MAX_SEALED_HEADERS,
    maxNameChars: MAX_SEALED_HEADER_NAME_CHARS,
    maxValueChars: MAX_SEALED_HEADER_VALUE_CHARS,
    maxReportedNameChars: MAX_REPORTED_HEADER_NAME_CHARS,
  }).map((issue) => ({
    path: issue.headerName !== undefined ? `headers.${issue.headerName}` : 'headers',
    reason: issue.reason,
  }));
}
