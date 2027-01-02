import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { Agent, fetch as undiciFetch, type Dispatcher, type RequestInit as UndiciRequestInit } from 'undici';
import { readConfigVar } from '../../config';
import type { S3Credentials } from '../credentials-vault';
import {
  IStorageAdapter,
  StorageAdapterError,
  StorageAdapterMetadata,
  StorageAuthenticationError,
  StorageInputError,
  StorageNotFoundError,
  StorageServiceError,
  StorageSsrfError,
  StorageTimeoutError,
  assertCredentialsObject,
} from './adapter-interface';
import {
  EMPTY_PAYLOAD_SHA256,
  SigV4SigningError,
  UNSIGNED_PAYLOAD,
  assertValidObjectKey,
  resolveS3Address,
  sha256Hex,
  signS3Request,
} from '../s3-sigv4';
import { OutboundRequestBlockedError, safeFetch, undiciResponseToWeb } from '../../security/safe-fetch';
import { escapeXmlText } from '../../text/escape';
import { isPrivateOrRestrictedHost, isSsrfBlockedError, validateUrlForSsrf } from '../../security/ssrf';
import { createLogger } from '../../logger';

const log = createLogger('storage/adapters/s3');

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** S3 multipart limits: every part but the last is at least 5 MiB, at most 5 GiB, and at most 10,000 parts. */
export const S3_MIN_PART_BYTES = 5 * MIB;
export const S3_MAX_PART_BYTES = 5 * GIB;
export const S3_MAX_PARTS = 10_000;
export const S3_DEFAULT_PART_BYTES = 8 * MIB;
const DEFAULT_REGION = 'us-east-1';
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_RETRY_BASE_DELAY_MS = 200;
export const MAX_RETRY_DELAY_MS = 5_000;
/** Inactivity timeout: reset whenever response bytes arrive (S3 keepalive whitespace counts). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/**
 * Absolute ceiling for one request, however steadily bytes trickle in, so a slow peer cannot hold
 * a connection open indefinitely. CompleteMultipartUpload of a large object can keep the response
 * open with whitespace for several minutes; 15 minutes leaves a wide margin above that and still
 * bounds a slow-loris peer. The BYOS adapter keeps it running for a downloaded body too. The
 * internal object client (s3-object-client.ts) ends it when the headers arrive, because a result is
 * streamed to a client at the client's pace; the inactivity timeout still bounds that body.
 */
export const S3_REQUEST_MAX_DURATION_MS = 15 * 60_000;
/** Error documents are small; a larger body is truncated so a hostile endpoint cannot exhaust memory. */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** The most of a ListObjectsV2 answer that is read: 1000 keys of 1024 bytes, with their markup, fit. */
export const MAX_LISTING_BODY_BYTES = 4 * MIB;
const PROVIDER = 's3';
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * Comma-separated `host[:port]` list of endpoints that may be private or plain HTTP, for a local
 * S3-compatible server during development. Honoured only when NODE_ENV is exactly "development".
 */
export const S3_DEV_ENDPOINT_ALLOWLIST_ENV = 'BYOS_S3_DEV_ENDPOINT_ALLOWLIST';

export const HTTP_NOT_FOUND = 404;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_SERVER_ERROR_MIN = 500;
export const HTTP_REDIRECT_MIN = 300;
export const HTTP_REDIRECT_MAX = 399;

export const NOT_FOUND_CODES: ReadonlySet<string> = new Set(['NoSuchKey', 'NoSuchBucket', 'NotFound']);
export const AUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccountProblem',
  'AllAccessDisabled',
  'ExpiredToken',
  'InvalidAccessKeyId',
  'InvalidSecurity',
  'InvalidToken',
  'SignatureDoesNotMatch',
  'TokenRefreshRequired',
]);
export const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'InternalError',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestTimeout',
  'ServiceUnavailable',
  'SlowDown',
  'Throttling',
  'ThrottlingException',
  'TooManyRequestsException',
]);
const XML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&apos;', "'"],
]);
/**
 * One predefined entity (group 1), a hexadecimal (group 2) or a decimal (group 3) character
 * reference. The digit runs are matched whole and bounded afterwards, so an over-long reference is
 * refused instead of being left in the text.
 */
const XML_REFERENCE_PATTERN = /&(?:(amp|lt|gt|quot|apos)|#x([0-9A-Fa-f]+)|#([0-9]+));/g;
const HEX_RADIX = 16;
const DECIMAL_RADIX = 10;
/**
 * The most digits a reference to any legal code point needs: U+10FFFF is `10FFFF` / `1114111`.
 * XML 1.0 section 4.1 also allows leading zeros (`&#0000034;`); a longer run is refused on purpose
 * (fail closed) rather than parsed, since no server pads a reference that way.
 */
const MAX_HEX_REFERENCE_DIGITS = 6;
const MAX_DECIMAL_REFERENCE_DIGITS = 7;
const XML_TAB = 0x09;
const XML_LINE_FEED = 0x0a;
const XML_CARRIAGE_RETURN = 0x0d;
const XML_CHAR_BMP_LOW_FIRST = 0x20;
const XML_CHAR_BMP_LOW_LAST = 0xd7ff;
const XML_CHAR_BMP_HIGH_FIRST = 0xe000;
const XML_CHAR_BMP_HIGH_LAST = 0xfffd;
const XML_CHAR_SUPPLEMENTARY_FIRST = 0x10000;
const XML_CHAR_SUPPLEMENTARY_LAST = 0x10ffff;
export const ERROR_ELEMENT_PATTERN = /<Error\b/;
/** S3 never sends a DTD; a document declaring one (or an entity) is refused instead of interpreted. */
const DTD_DECLARATION_PATTERN = /<!(?:DOCTYPE|ENTITY)/i;
export const MALFORMED_XML_CODE = 'MalformedXML';
export const NO_SUCH_UPLOAD_CODE = 'NoSuchUpload';
export const BODY_LENGTH_MISMATCH_CODE = 'BodyLengthMismatch';
/** A 2xx Complete answer that does not prove the object was assembled. */
export const UNCONFIRMED_COMPLETION_CODE = 'UnconfirmedCompletion';
export const COMPLETE_RESULT_ELEMENT = '<CompleteMultipartUploadResult';
/** XML whitespace (space, tab, LF, CR): S3 pads a slow Complete with it before the result. */
export const XML_WHITESPACE_BYTES: ReadonlySet<number> = new Set([0x20, 0x09, 0x0a, 0x0d]);

export interface S3AdapterOptions {
  /** Multipart part size; at least 5 MiB. Grows automatically to stay within 10,000 parts. */
  partSizeBytes?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  /** Absolute per-request ceiling; defaults to S3_REQUEST_MAX_DURATION_MS. */
  maxRequestDurationMs?: number;
}

export interface S3ErrorDocument {
  code?: string;
  message?: string;
  requestId?: string;
}

/** XML 1.0 production `Char`: the code points a document, and so a character reference, may name. */
function isXmlChar(codePoint: number): boolean {
  // Checked in order of frequency: almost every reference names a code point below U+D800.
  if (codePoint >= XML_CHAR_BMP_LOW_FIRST && codePoint <= XML_CHAR_BMP_LOW_LAST) {
    return true;
  }
  if (codePoint === XML_TAB || codePoint === XML_LINE_FEED || codePoint === XML_CARRIAGE_RETURN) {
    return true;
  }
  if (codePoint >= XML_CHAR_BMP_HIGH_FIRST && codePoint <= XML_CHAR_BMP_HIGH_LAST) {
    return true;
  }
  return codePoint >= XML_CHAR_SUPPLEMENTARY_FIRST && codePoint <= XML_CHAR_SUPPLEMENTARY_LAST;
}

function decodeCharacterReference(digits: string, radix: number, maxDigits: number): string {
  const codePoint = digits.length <= maxDigits ? Number.parseInt(digits, radix) : Number.NaN;
  if (!isXmlChar(codePoint)) {
    throw new StorageServiceError('S3 response has an invalid XML character reference', PROVIDER, {
      code: MALFORMED_XML_CODE,
      retryable: false,
    });
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Decodes the five predefined entities and numeric character references in one pass (a decoded
 * `&` never starts another reference). Servers differ in how they write a quote: some send
 * `&quot;`, others `&#34;` (XML 1.0 section 4.1 allows both). A reference to a code point
 * XML forbids, such as `&#0;` or a surrogate, throws a MalformedXML StorageServiceError.
 */
export function decodeXmlText(text: string): string {
  return text.replace(XML_REFERENCE_PATTERN, (reference, named?: string, hex?: string, decimal?: string) => {
    if (named !== undefined) {
      return XML_ENTITIES.get(reference) ?? reference;
    }
    if (hex !== undefined) {
      return decodeCharacterReference(hex, HEX_RADIX, MAX_HEX_REFERENCE_DIGITS);
    }
    return decodeCharacterReference(decimal as string, DECIMAL_RADIX, MAX_DECIMAL_REFERENCE_DIGITS);
  });
}

export { escapeXmlText };

/** The only S3 response elements the adapter reads. */
export type S3XmlElement =
  | 'Code'
  | 'Message'
  | 'RequestId'
  | 'UploadId'
  | 'ETag'
  | 'Key'
  | 'Size'
  | 'LastModified'
  | 'IsTruncated'
  | 'NextContinuationToken'
  | 'PartNumber'
  | 'NextPartNumberMarker'
  | 'NextKeyMarker'
  | 'NextUploadIdMarker'
  | 'EncodingType';

function isXmlSpaceCode(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
}

function isXmlNcNameStart(ch: number): boolean {
  return (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a) || ch === 0x5f;
}

function isXmlNcNameChar(ch: number): boolean {
  return (
    isXmlNcNameStart(ch) ||
    (ch >= 0x30 && ch <= 0x39) ||
    ch === 0x2d ||
    ch === 0x2e
  );
}

export interface XmlOpenTagMatch {
  tagStart: number;
  tagEnd: number;
  prefix: string;
  selfClosing: boolean;
}

function matchXmlElementNameAt(
  xml: string,
  localName: string,
  lt: number
): { prefix: string; afterName: number } | undefined {
  const len = xml.length;
  const first = xml.charCodeAt(lt + 1);
  if (first === 0x2f || first === 0x3f || first === 0x21) return undefined;
  if (xml.startsWith(localName, lt + 1)) {
    return { prefix: '', afterName: lt + 1 + localName.length };
  }
  if (!isXmlNcNameStart(first)) return undefined;
  let p = lt + 2;
  while (p < len && isXmlNcNameChar(xml.charCodeAt(p))) p++;
  if (p < len && xml.charCodeAt(p) === 0x3a && xml.startsWith(localName, p + 1)) {
    return { prefix: xml.slice(lt + 1, p), afterName: p + 1 + localName.length };
  }
  return undefined;
}

function scanXmlOpenTagAttributes(
  xml: string,
  lt: number,
  afterName: number,
  prefix: string
): XmlOpenTagMatch | undefined {
  const len = xml.length;
  let i = afterName + 1;
  let quote = 0;
  while (i < len) {
    const ch = xml.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 0x22 || ch === 0x27) {
      quote = ch;
    } else if (ch === 0x3e) {
      let back = i - 1;
      while (back > afterName && isXmlSpaceCode(xml.charCodeAt(back))) back--;
      return { tagStart: lt, tagEnd: i + 1, prefix, selfClosing: xml.charCodeAt(back) === 0x2f };
    } else if (ch === 0x3c) {
      return undefined;
    }
    i++;
  }
  return undefined;
}

/**
 * Finds the next opening tag matching `localName` with an optional XML namespace prefix
 * (`<Name>`, `<s3:Name>`, `<Name xmlns="...">`) using linear character scanning without dynamic regexes.
 */
export function findXmlOpenTag(xml: string, localName: string, fromIndex: number = 0): XmlOpenTagMatch | undefined {
  const len = xml.length;
  let lt = xml.indexOf('<', fromIndex);
  while (lt !== -1 && lt + 1 < len) {
    const matched = matchXmlElementNameAt(xml, localName, lt);
    if (matched && matched.afterName < len) {
      const { prefix, afterName } = matched;
      const delim = xml.charCodeAt(afterName);
      if (delim === 0x3e) {
        return { tagStart: lt, tagEnd: afterName + 1, prefix, selfClosing: false };
      }
      if (delim === 0x2f && afterName + 1 < len && xml.charCodeAt(afterName + 1) === 0x3e) {
        return { tagStart: lt, tagEnd: afterName + 2, prefix, selfClosing: true };
      }
      if (isXmlSpaceCode(delim)) {
        const scanned = scanXmlOpenTagAttributes(xml, lt, afterName, prefix);
        if (scanned) return scanned;
      }
    }
    lt = xml.indexOf('<', lt + 1);
  }
  return undefined;
}

export function findXmlCloseTag(
  xml: string,
  localName: string,
  prefix: string,
  fromIndex: number = 0
): { tagStart: number; tagEnd: number } | undefined {
  const qname = prefix ? `${prefix}:${localName}` : localName;
  const needle = `</${qname}`;
  const len = xml.length;
  let pos = xml.indexOf(needle, fromIndex);
  while (pos !== -1) {
    let i = pos + needle.length;
    while (i < len && isXmlSpaceCode(xml.charCodeAt(i))) i++;
    if (i < len && xml.charCodeAt(i) === 0x3e) {
      return { tagStart: pos, tagEnd: i + 1 };
    }
    pos = xml.indexOf(needle, pos + 2);
  }
  return undefined;
}

export function hasXmlOpenTag(xml: string, localName: string): boolean {
  return findXmlOpenTag(xml, localName, 0) !== undefined;
}

/**
 * Returns the decoded text of the first `<name>text</name>` (with optional namespace prefix or attributes)
 * whose content has no markup, using plain character search (no pattern is built from input).
 */
export function readXmlElement(xml: string, name: S3XmlElement): string | undefined {
  let from = 0;
  while (from < xml.length) {
    const open = findXmlOpenTag(xml, name, from);
    if (!open) {
      return undefined;
    }
    if (open.selfClosing) {
      return '';
    }
    const nextTag = xml.indexOf('<', open.tagEnd);
    if (nextTag === -1) {
      return undefined;
    }
    const qname = open.prefix ? `${open.prefix}:${name}` : name;
    const closePrefix = `</${qname}`;
    if (xml.startsWith(closePrefix, nextTag)) {
      let endIdx = nextTag + closePrefix.length;
      while (endIdx < xml.length && isXmlSpaceCode(xml.charCodeAt(endIdx))) endIdx++;
      if (endIdx < xml.length && xml.charCodeAt(endIdx) === 0x3e) {
        return decodeXmlText(xml.slice(open.tagEnd, nextTag));
      }
    }
    from = open.tagEnd;
  }
  return undefined;
}

export function declaresDtd(xml: string): boolean {
  return DTD_DECLARATION_PATTERN.test(xml);
}

/**
 * Extracts Code, Message, and RequestId from an S3 `<Error>` document. Elements are read as
 * plain text: only the predefined entities and numeric character references are decoded, and a
 * document that declares a DTD or entity, or holds an illegal character reference, yields
 * nothing, so the HTTP status alone decides the error.
 */
export function parseS3ErrorXml(xml: string): S3ErrorDocument {
  if (declaresDtd(xml)) {
    return {};
  }
  try {
    return {
      code: readXmlElement(xml, 'Code'),
      message: readXmlElement(xml, 'Message'),
      requestId: readXmlElement(xml, 'RequestId'),
    };
  } catch (error) {
    if (error instanceof StorageServiceError && error.code === MALFORMED_XML_CODE) {
      return {};
    }
    throw error;
  }
}

const DEVELOPMENT_ENV = 'development';
let ignoredAllowlistWarned = false;

/** Opt-in: the allowlist is honoured only when NODE_ENV is exactly "development". */
function readDevAllowlist(): ReadonlySet<string> {
  const raw = readConfigVar(S3_DEV_ENDPOINT_ALLOWLIST_ENV) ?? '';
  if (readConfigVar('NODE_ENV') !== DEVELOPMENT_ENV) {
    if (raw.trim() && !ignoredAllowlistWarned) {
      ignoredAllowlistWarned = true;
      log.warn(`[S3StorageAdapter] ${S3_DEV_ENDPOINT_ALLOWLIST_ENV} is set but ignored because NODE_ENV is not "${DEVELOPMENT_ENV}".`);
    }
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** The allowlist entry (from server configuration) that exactly equals the origin's host[:port], if any. */
function findDevAllowlistEntry(origin: URL): string | undefined {
  const host = origin.host.toLowerCase();
  return [...readDevAllowlist()].find((entry) => entry === host);
}

let devAgent: Dispatcher | null = null;

/** Connection agent for development-allowlisted endpoints only; it does not pin public IPs. */
function devDispatcher(): Dispatcher {
  devAgent ??= new Agent();
  return devAgent;
}

export function toNodeReadable(stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>): Readable {
  if ('getReader' in stream) {
    // Boundary cast: lib.dom ReadableStream and node:stream/web ReadableStream are structurally compatible at runtime.
    return Readable.fromWeb(stream as unknown as NodeWebReadableStream<Uint8Array>);
  }
  return stream instanceof Readable ? stream : Readable.from(stream as AsyncIterable<Uint8Array>);
}

/** Splits a stream into buffers of exactly `chunkSize` bytes (the last may be shorter), holding one chunk at a time. */
export async function* readChunks(stream: Readable, chunkSize: number): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  for await (const piece of stream) {
    let buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece as Uint8Array);
    while (pendingBytes + buf.length >= chunkSize) {
      const take = chunkSize - pendingBytes;
      pending.push(buf.subarray(0, take));
      yield Buffer.concat(pending, chunkSize);
      pending = [];
      pendingBytes = 0;
      buf = buf.subarray(take);
    }
    if (buf.length > 0) {
      pending.push(buf);
      pendingBytes += buf.length;
    }
  }
  if (pendingBytes > 0) {
    yield Buffer.concat(pending, pendingBytes);
  }
}

export function stripQuotes(etag: string | null | undefined): string | undefined {
  return etag ? etag.replace(/"/g, '') : undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/** Index of the first non-whitespace byte, or the length when the chunk is all whitespace. */
function firstContentByte(chunk: Uint8Array): number {
  let i = 0;
  while (i < chunk.length && XML_WHITESPACE_BYTES.has(chunk[i])) i++;
  return i;
}

/**
 * Reads at most `maxBytes` (MAX_ERROR_BODY_BYTES) of a response body, not counting leading whitespace, which
 * S3 sends as keepalive while completing an upload. `onBytes` runs for every chunk so the caller
 * can extend its inactivity deadline.
 */
export async function readLimitedText(res: Response, onBytes?: () => void, maxBytes: number = MAX_ERROR_BODY_BYTES): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let started = false;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    onBytes?.();
    let content = value;
    if (!started) {
      content = value.subarray(firstContentByte(value));
      started = content.length > 0;
    }
    if (content.length > 0) {
      chunks.push(content);
      total += content.length;
    }
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf-8');
}

type RequestBody = Buffer | Readable;

function isRetryable(err: StorageAdapterError): boolean {
  return err instanceof StorageTimeoutError || (err instanceof StorageServiceError && err.retryable);
}

/**
 * A CompleteMultipartUpload failure after which the object may exist anyway: a timeout, a
 * retryable service or transport error, or a retry that finds the upload already gone.
 */
function isAmbiguousCompletion(err: unknown): boolean {
  return (
    err instanceof StorageTimeoutError ||
    (err instanceof StorageServiceError &&
      (err.retryable || err.code === NO_SUCH_UPLOAD_CODE || err.code === UNCONFIRMED_COMPLETION_CODE))
  );
}

const PART_MD5_PATTERN = /^[0-9a-f]{32}$/i;

/**
 * MD5 digest for the S3 ETag. This computes an S3 protocol integrity checksum, not a security
 * control: S3 defines object and multipart ETags as MD5, so no other hash can be compared.
 */
export function s3EtagMd5(data: Buffer): Buffer {
  return crypto.createHash('md5').update(data).digest(); // NOSONAR S4790: S3 protocol ETag checksum, not a security control
}

/**
 * The ETag S3 gives a completed multipart object: MD5 of the concatenated binary part MD5s, then
 * `-<part count>`. MD5 is S3's integrity checksum here, not a security control. Returns undefined
 * when a part ETag is not a plain MD5 (e.g. server-side encryption with KMS), in which case
 * completion cannot be proven this way.
 */
export function expectedMultipartEtag(partEtags: readonly string[]): string | undefined {
  const digests: Buffer[] = [];
  for (const etag of partEtags) {
    const hex = etag.replace(/"/g, '');
    if (!PART_MD5_PATTERN.test(hex)) return undefined;
    digests.push(Buffer.from(hex, 'hex'));
  }
  return `${s3EtagMd5(Buffer.concat(digests)).toString('hex')}-${partEtags.length}`;
}

/** Wraps a failure of the caller's source stream; StorageAdapterErrors pass through unchanged. */
function wrapSourceError(err: unknown): StorageAdapterError {
  if (err instanceof StorageAdapterError) return err;
  return new StorageServiceError('Upload source stream failed', PROVIDER, { retryable: false }, err);
}

interface S3Request {
  method: 'GET' | 'PUT' | 'POST' | 'HEAD' | 'DELETE';
  key: string;
  query?: Array<[string, string]>;
  headers?: Record<string, string>;
  body?: RequestBody;
  payloadHash: string;
  /** Whether the body can be sent again; a consumed stream cannot be retried. */
  replayable: boolean;
  /** Return a 404 response to the caller instead of throwing. */
  allowNotFound?: boolean;
  /** Keep the deadlines running after a successful response so the caller can bound the body. */
  streamBody?: boolean;
  /** Treat an `<Error>` document in a 2xx body as a failure (CompleteMultipartUpload) and return the body text. */
  readBody?: boolean;
  /** The most of a `readBody` answer that is read; MAX_ERROR_BODY_BYTES when absent. */
  maxBodyBytes?: number;
}

/** The request's deadlines, handed to the caller when the response body is streamed onward. */
interface RequestDeadlines {
  /** Extends the inactivity deadline; call on every received chunk. */
  touch: () => void;
  clear: () => void;
  /** Aborted when either deadline fires; it is the fetch's signal, so undici releases the socket. */
  signal: AbortSignal;
  timedOutAfterMs: () => number | undefined;
}

interface S3Response {
  res: Response;
  text?: string;
  /** Present only for `streamBody` requests: the deadlines keep running for the body. */
  deadlines?: RequestDeadlines;
}

/**
 * S3-compatible BYOS adapter with SigV4 header authentication. Every request goes through
 * safeFetch (SSRF validation plus connect-time IP pinning) over TLS; a private or plain-HTTP
 * endpoint is only reachable when it is listed in the development allowlist.
 */
export class S3StorageAdapter implements IStorageAdapter {
  readonly providerName = PROVIDER;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #sessionToken?: string;
  private readonly bucket: string;
  private readonly region: string;
  private readonly endpoint?: string;
  private readonly forcePathStyle?: boolean;
  private readonly devAllowlisted: boolean;
  /** Origin built from the server-side allowlist entry, never from customer input. */
  private readonly devOrigin?: string;
  private readonly origin: URL;
  private readonly partSizeBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxRequestDurationMs: number;

  constructor(credentials: S3Credentials, options: S3AdapterOptions = {}) {
    assertCredentialsObject(credentials, PROVIDER);
    if (
      typeof credentials.bucket !== 'string' ||
      !credentials.bucket ||
      typeof credentials.accessKeyId !== 'string' ||
      !credentials.accessKeyId ||
      typeof credentials.secretAccessKey !== 'string' ||
      !credentials.secretAccessKey
    ) {
      throw new StorageAuthenticationError('bucket, accessKeyId, and secretAccessKey are required', PROVIDER);
    }
    if (credentials.sessionToken !== undefined && typeof credentials.sessionToken !== 'string') {
      throw new StorageInputError('Invalid S3 sessionToken: expected string', PROVIDER);
    }
    if (credentials.region !== undefined && (typeof credentials.region !== 'string' || credentials.region.length === 0)) {
      throw new StorageInputError('Invalid S3 region: expected non-empty string', PROVIDER);
    }
    if (credentials.endpoint !== undefined && (typeof credentials.endpoint !== 'string' || credentials.endpoint.length === 0)) {
      throw new StorageInputError('Invalid S3 endpoint: expected non-empty string', PROVIDER);
    }
    if (credentials.forcePathStyle !== undefined && typeof credentials.forcePathStyle !== 'boolean') {
      throw new StorageInputError('Invalid S3 forcePathStyle: expected boolean', PROVIDER);
    }
    this.#accessKeyId = credentials.accessKeyId;
    this.#secretAccessKey = credentials.secretAccessKey;
    this.#sessionToken = credentials.sessionToken || undefined;
    this.bucket = credentials.bucket;
    this.region = credentials.region ?? DEFAULT_REGION;
    this.endpoint = credentials.endpoint;
    this.forcePathStyle = credentials.forcePathStyle;

    const partSize = options.partSizeBytes ?? S3_DEFAULT_PART_BYTES;
    if (!Number.isInteger(partSize) || partSize < S3_MIN_PART_BYTES || partSize > S3_MAX_PART_BYTES) {
      throw new StorageAdapterError(
        `Part size must be an integer between ${S3_MIN_PART_BYTES} and ${S3_MAX_PART_BYTES} bytes`,
        PROVIDER
      );
    }
    this.partSizeBytes = partSize;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxRequestDurationMs = Math.max(1, options.maxRequestDurationMs ?? S3_REQUEST_MAX_DURATION_MS);

    this.origin = this.parseOrigin(this.address('').origin);
    const devEntry = findDevAllowlistEntry(this.origin);
    this.devAllowlisted = devEntry !== undefined;
    if (devEntry !== undefined) {
      this.devOrigin = `${this.origin.protocol === 'https:' ? 'https:' : 'http:'}//${devEntry}`;
    }
    this.assertEndpointPolicy(this.origin);
  }

  /**
   * Resolves the endpoint host and refuses it when any address is private, loopback, or
   * link-local. Used when credentials are registered; every request is checked again at
   * connect time because DNS can change.
   */
  async verifyEndpoint(): Promise<void> {
    if (this.devAllowlisted) return;
    if (!(await validateUrlForSsrf(this.origin))) {
      throw new StorageSsrfError(this.origin.host, PROVIDER);
    }
  }

  /** Static checks before any request: TLS and no private or metadata host, unless dev-allowlisted. */
  private assertEndpointPolicy(origin: URL): void {
    if (this.devAllowlisted) return;
    if (origin.protocol !== 'https:') {
      throw new StorageSsrfError(`${origin.protocol}//${origin.host} (TLS is required)`, PROVIDER);
    }
    if (isPrivateOrRestrictedHost(origin.hostname)) {
      throw new StorageSsrfError(origin.host, PROVIDER);
    }
  }

  private address(key: string) {
    try {
      return resolveS3Address({
        bucket: this.bucket,
        key,
        region: this.region,
        endpoint: this.endpoint,
        forcePathStyle: this.forcePathStyle,
      });
    } catch (err) {
      if (err instanceof SigV4SigningError) {
        throw new StorageAdapterError(err.message, PROVIDER, err);
      }
      throw err;
    }
  }

  private parseOrigin(origin: string): URL {
    try {
      return new URL(origin);
    } catch (err) {
      throw new StorageAdapterError('S3 endpoint does not form a valid URL', PROVIDER, err);
    }
  }

  private toKey(remotePath: string): string {
    const key = remotePath.replace(/^\/+/, '');
    try {
      assertValidObjectKey(key);
    } catch (err) {
      throw new StorageAdapterError(err instanceof Error ? err.message : 'Invalid object key', PROVIDER, err);
    }
    return key;
  }

  private retryDelay(attempt: number): number {
    const ceiling = Math.min(MAX_RETRY_DELAY_MS, this.retryBaseDelayMs * 2 ** (attempt - 1));
    return ceiling > 0 ? crypto.randomInt(0, ceiling + 1) : 0;
  }

  private async fetchOnce(url: string, init: UndiciRequestInit): Promise<Response> {
    if (this.devOrigin !== undefined) {
      // The host comes from the server-side allowlist; only the signed path and query come from the request.
      const target = new URL(url);
      const devUrl = `${this.devOrigin}${target.pathname}${target.search}`;
      return undiciResponseToWeb(await undiciFetch(devUrl, { ...init, redirect: 'manual', dispatcher: devDispatcher() }));
    }
    return safeFetch(url, init, { maxRedirects: 0 });
  }

  private async toServiceError(
    res: Response,
    key: string,
    body?: string,
    onBytes?: () => void
  ): Promise<StorageAdapterError> {
    const text = body ?? (await readLimitedText(res, onBytes));
    const doc = parseS3ErrorXml(text);
    const status = res.status;
    if (doc.code === NO_SUCH_UPLOAD_CODE) {
      return new StorageServiceError('Multipart upload no longer exists', PROVIDER, {
        statusCode: status,
        code: doc.code,
        requestId: doc.requestId,
        retryable: false,
      });
    }
    if (status === HTTP_NOT_FOUND || (doc.code && NOT_FOUND_CODES.has(doc.code))) {
      return new StorageNotFoundError(key, PROVIDER);
    }
    if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN || (doc.code && AUTH_ERROR_CODES.has(doc.code))) {
      return new StorageAuthenticationError(`${doc.code ?? `HTTP ${status}`}${doc.message ? `: ${doc.message}` : ''}`, PROVIDER);
    }
    if (status >= HTTP_REDIRECT_MIN && status <= HTTP_REDIRECT_MAX) {
      return new StorageServiceError(
        `S3 endpoint answered with a redirect (HTTP ${status}); check the bucket region and endpoint`,
        PROVIDER,
        { statusCode: status, code: doc.code, requestId: doc.requestId, retryable: false }
      );
    }
    const retryable =
      status >= HTTP_SERVER_ERROR_MIN ||
      status === HTTP_TOO_MANY_REQUESTS ||
      (doc.code !== undefined && RETRYABLE_ERROR_CODES.has(doc.code));
    return new StorageServiceError(
      `S3 request failed (HTTP ${status}${doc.code ? ` ${doc.code}` : ''})${doc.message ? `: ${doc.message}` : ''}`,
      PROVIDER,
      { statusCode: status, code: doc.code, requestId: doc.requestId, retryable }
    );
  }

  private mapTransportError(err: unknown): StorageAdapterError {
    if (err instanceof StorageAdapterError) return err;
    if (err instanceof OutboundRequestBlockedError) {
      if (/redirect/i.test(err.message)) {
        return new StorageServiceError(
          'S3 endpoint answered with a redirect; check the bucket region and endpoint',
          PROVIDER,
          { code: 'Redirect', retryable: false },
          err
        );
      }
      return new StorageSsrfError(err.target, PROVIDER);
    }
    // The address changed between the check and the connection: a verdict on the endpoint, not a failure to try again.
    if (isSsrfBlockedError(err)) return new StorageSsrfError(this.origin.host, PROVIDER);
    const message = err instanceof Error ? err.message : String(err);
    return new StorageServiceError(`S3 request failed: ${message}`, PROVIDER, { retryable: true }, err);
  }

  /**
   * Types a failure while a request or body is in flight: a deadline firing (`timedOutAfterMs`
   * names which one), or the connection dropping.
   */
  private mapBodyError(err: unknown, timedOutAfterMs?: number): StorageAdapterError {
    if (err instanceof StorageAdapterError) return err;
    if (timedOutAfterMs !== undefined) return new StorageTimeoutError(timedOutAfterMs, PROVIDER);
    if (isAbortError(err)) return new StorageTimeoutError(this.requestTimeoutMs, PROVIDER);
    return this.mapTransportError(err);
  }

  /**
   * Starts both deadlines for one attempt: the inactivity timeout, which received bytes reset
   * (whitespace keepalives keep a Complete alive), and the absolute ceiling, which never moves.
   */
  private startDeadlines(): RequestDeadlines {
    const controller = new AbortController();
    let timedOutAfterMs: number | undefined;
    const abortAfter = (ms: number) => () => {
      timedOutAfterMs ??= ms;
      controller.abort();
    };
    const onInactive = abortAfter(this.requestTimeoutMs);
    let timer = setTimeout(onInactive, this.requestTimeoutMs);
    const ceiling = setTimeout(abortAfter(this.maxRequestDurationMs), this.maxRequestDurationMs);
    return {
      touch: () => {
        clearTimeout(timer);
        timer = setTimeout(onInactive, this.requestTimeoutMs);
      },
      clear: () => {
        clearTimeout(timer);
        clearTimeout(ceiling);
      },
      signal: controller.signal,
      timedOutAfterMs: () => timedOutAfterMs,
    };
  }

  private sign(request: S3Request, address: { origin: string; path: string }) {
    return signS3Request({
      method: request.method,
      origin: address.origin,
      path: address.path,
      query: request.query,
      headers: request.headers,
      payloadHash: request.payloadHash,
      credentials: {
        accessKeyId: this.#accessKeyId,
        secretAccessKey: this.#secretAccessKey,
        sessionToken: this.#sessionToken,
      },
      region: this.region,
    });
  }

  /** One signed attempt under fresh deadlines; `streamBody` successes keep the deadlines running. */
  private async attemptOnce(
    request: S3Request,
    address: { origin: string; path: string }
  ): Promise<{ ok: S3Response } | { error: StorageAdapterError }> {
    const signed = this.sign(request, address);
    const deadlines = this.startDeadlines();
    let res: Response;
    try {
      res = await this.fetchOnce(signed.url, {
        method: request.method,
        headers: signed.headers,
        body: request.body,
        duplex: request.body instanceof Readable ? 'half' : undefined,
        signal: deadlines.signal,
      } as UndiciRequestInit);
    } catch (err) {
      deadlines.clear();
      return { error: this.mapBodyError(err, deadlines.timedOutAfterMs()) };
    }

    let handedOver = false;
    try {
      const outcome = await this.readOutcome(res, request, deadlines.touch);
      if ('ok' in outcome && request.streamBody && outcome.ok.res.ok) {
        handedOver = true;
        return { ok: { ...outcome.ok, deadlines } };
      }
      return outcome;
    } catch (err) {
      return { error: this.mapBodyError(err, deadlines.timedOutAfterMs()) };
    } finally {
      if (!handedOver) deadlines.clear();
    }
  }

  private async send(request: S3Request): Promise<S3Response> {
    const address = this.address(request.key);
    let lastError: StorageAdapterError | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (attempt > 1) {
        await sleep(this.retryDelay(attempt - 1));
      }
      const outcome = await this.attemptOnce(request, address);
      if ('ok' in outcome) {
        return outcome.ok;
      }
      lastError = outcome.error;
      if (!(isRetryable(lastError) && request.replayable)) {
        throw lastError;
      }
    }
    throw lastError ?? new StorageServiceError('S3 request failed', PROVIDER, { retryable: false });
  }

  /** Decides whether a response is the result or an error; DTD-bearing bodies are refused. */
  private async readOutcome(
    res: Response,
    request: S3Request,
    onBytes: () => void
  ): Promise<{ ok: S3Response } | { error: StorageAdapterError }> {
    if (res.status === HTTP_NOT_FOUND && request.allowNotFound) {
      await res.body?.cancel();
      return { ok: { res } };
    }
    if (res.ok && !request.readBody) {
      return { ok: { res } };
    }
    if (!res.ok) {
      return { error: await this.toServiceError(res, request.key, undefined, onBytes) };
    }
    const text = await readLimitedText(res, onBytes, request.maxBodyBytes);
    if (declaresDtd(text)) {
      return {
        error: new StorageServiceError('S3 response declares a DTD and was refused', PROVIDER, {
          statusCode: res.status,
          code: MALFORMED_XML_CODE,
          retryable: false,
        }),
      };
    }
    if (ERROR_ELEMENT_PATTERN.test(text)) {
      return { error: await this.toServiceError(res, request.key, text) };
    }
    return { ok: { res, text } };
  }

  async downloadStream(remotePath: string): Promise<NodeJS.ReadableStream> {
    const key = this.toKey(remotePath);
    const { res, deadlines } = await this.send({
      method: 'GET',
      key,
      payloadHash: EMPTY_PAYLOAD_SHA256,
      replayable: true,
      streamBody: true,
    });
    if (!res.body || !deadlines) {
      deadlines?.clear();
      return Readable.from([]);
    }
    return this.boundedBody(res, deadlines);
  }

  /**
   * Streams a response body under the request's deadlines: every chunk extends the inactivity
   * timeout, the absolute ceiling keeps counting from the request start, and Content-Length, when
   * present, must match exactly. Any failure destroys the stream with a typed storage error.
   */
  private boundedBody(res: Response, deadlines: RequestDeadlines): Readable {
    const lengthHeader = res.headers.get('content-length');
    const declared = lengthHeader === null ? undefined : Number.parseInt(lengthHeader, 10);
    if (!res.body) {
      throw new StorageServiceError('S3 response did not include a body stream', this.providerName, { retryable: false });
    }
    const source = toNodeReadable(res.body);
    let received = 0;
    const lengthError = () =>
      new StorageServiceError(
        `Response body length ${received} does not match Content-Length ${declared}`,
        PROVIDER,
        { code: BODY_LENGTH_MISMATCH_CODE, retryable: false }
      );

    const output = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        deadlines.touch();
        received += chunk.length;
        if (declared !== undefined && received > declared) {
          callback(lengthError());
          return;
        }
        callback(null, chunk);
      },
      flush: (callback) => {
        deadlines.clear();
        callback(declared !== undefined && received !== declared ? lengthError() : null);
      },
    });

    const fail = (err: unknown) => {
      deadlines.clear();
      if (!output.destroyed) output.destroy(this.mapBodyError(err, deadlines.timedOutAfterMs()));
    };
    const onAbort = () => fail(new StorageTimeoutError(deadlines.timedOutAfterMs() ?? this.requestTimeoutMs, PROVIDER));
    deadlines.signal.addEventListener('abort', onAbort, { once: true });
    source.on('error', fail);
    output.on('close', () => {
      deadlines.clear();
      deadlines.signal.removeEventListener('abort', onAbort);
      source.destroy();
    });
    source.pipe(output);
    return output;
  }

  /**
   * One page of ListObjectsV2 under `prefix`, as the XML the store answered. The keys come URL encoded (`encoding-type=url`), so
   * a key XML cannot carry still lists. An answer cut at MAX_LISTING_BODY_BYTES is refused, not read short.
   */
  async listObjectsXml(prefix: string, page: { maxKeys: number; continuationToken?: string }): Promise<string> {
    const query: Array<[string, string]> = [
      ['list-type', '2'],
      ['max-keys', String(page.maxKeys)],
      ['encoding-type', 'url'],
    ];
    if (prefix !== '') query.push(['prefix', prefix]);
    if (page.continuationToken) query.push(['continuation-token', page.continuationToken]);
    const { text } = await this.send({
      method: 'GET',
      key: '',
      query,
      payloadHash: EMPTY_PAYLOAD_SHA256,
      replayable: true,
      readBody: true,
      maxBodyBytes: MAX_LISTING_BODY_BYTES,
    });
    if (text === undefined || !text.includes('</ListBucketResult>')) {
      throw new StorageServiceError('The listing answer is incomplete or larger than this client reads', PROVIDER, { retryable: false });
    }
    return text;
  }

  async head(remotePath: string): Promise<StorageAdapterMetadata | null> {
    const key = this.toKey(remotePath);
    const { res } = await this.send({
      method: 'HEAD',
      key,
      payloadHash: EMPTY_PAYLOAD_SHA256,
      replayable: true,
      allowNotFound: true,
    });
    if (res.status === HTTP_NOT_FOUND) {
      return null;
    }
    const length = res.headers.get('content-length');
    const lastModified = res.headers.get('last-modified');
    return {
      size: length ? Number.parseInt(length, 10) : 0,
      etag: stripQuotes(res.headers.get('etag')),
      contentType: res.headers.get('content-type') ?? undefined,
      lastModified: lastModified ? new Date(lastModified) : undefined,
    };
  }

  async delete(remotePath: string): Promise<boolean> {
    const key = this.toKey(remotePath);
    const { res } = await this.send({
      method: 'DELETE',
      key,
      payloadHash: EMPTY_PAYLOAD_SHA256,
      replayable: true,
      allowNotFound: true,
    });
    return res.status !== HTTP_NOT_FOUND;
  }

  async uploadStream(
    remotePath: string,
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
    options?: { contentType?: string; size?: number }
  ): Promise<StorageAdapterMetadata> {
    const key = this.toKey(remotePath);
    const contentType = options?.contentType || DEFAULT_CONTENT_TYPE;
    const size = options?.size;
    if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
      throw new StorageAdapterError(`Invalid upload size: ${size}`, PROVIDER);
    }
    const source = toNodeReadable(stream);

    if (size !== undefined && size <= this.partSizeBytes) {
      return this.putStreamed(key, source, size, contentType);
    }
    return this.putChunked(key, source, contentType, this.partSizeFor(size));
  }

  /** Part size that keeps an upload of `size` bytes within 10,000 parts. */
  private partSizeFor(size: number | undefined): number {
    if (size === undefined) return this.partSizeBytes;
    const needed = Math.ceil(size / S3_MAX_PARTS);
    const partSize = Math.max(this.partSizeBytes, Math.ceil(needed / MIB) * MIB);
    if (partSize > S3_MAX_PART_BYTES) {
      throw new StorageAdapterError(`Object of ${size} bytes exceeds the multipart upload limit`, PROVIDER);
    }
    return partSize;
  }

  /** PutObject with a streamed, unsigned payload of a known length. A consumed stream is not retried. */
  private async putStreamed(key: string, source: Readable, size: number, contentType: string): Promise<StorageAdapterMetadata> {
    const { res } = await this.send({
      method: 'PUT',
      key,
      headers: { 'content-type': contentType, 'content-length': String(size) },
      body: size === 0 ? Buffer.alloc(0) : source,
      payloadHash: UNSIGNED_PAYLOAD,
      replayable: false,
    });
    if (size === 0) source.resume();
    return { size, etag: stripQuotes(res.headers.get('etag')), contentType, lastModified: new Date() };
  }

  private async putBuffer(key: string, body: Buffer, contentType: string): Promise<StorageAdapterMetadata> {
    const { res } = await this.send({
      method: 'PUT',
      key,
      headers: { 'content-type': contentType },
      body,
      payloadHash: sha256Hex(body),
      replayable: true,
    });
    return { size: body.length, etag: stripQuotes(res.headers.get('etag')), contentType, lastModified: new Date() };
  }

  /** Reads the stream one part at a time: one part is a PutObject, more become a multipart upload. */
  private async putChunked(key: string, source: Readable, contentType: string, partSize: number): Promise<StorageAdapterMetadata> {
    const chunks = readChunks(source, partSize);
    try {
      const first = await chunks.next();
      if (first.done) {
        return await this.putBuffer(key, Buffer.alloc(0), contentType);
      }
      const second = await chunks.next();
      if (second.done) {
        return await this.putBuffer(key, first.value, contentType);
      }
      return await this.multipartUpload(key, contentType, [first.value, second.value], chunks);
    } catch (err) {
      throw wrapSourceError(err);
    } finally {
      await chunks.return(undefined);
    }
  }

  private async multipartUpload(
    key: string,
    contentType: string,
    initialParts: Buffer[],
    rest: AsyncGenerator<Buffer>
  ): Promise<StorageAdapterMetadata> {
    const uploadId = await this.createMultipartUpload(key, contentType);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    let total = 0;
    try {
      const upload = async (body: Buffer): Promise<void> => {
        const partNumber = parts.length + 1;
        if (partNumber > S3_MAX_PARTS) {
          throw new StorageAdapterError(`Upload exceeds ${S3_MAX_PARTS} parts`, PROVIDER);
        }
        parts.push({ partNumber, etag: await this.uploadPart(key, uploadId, partNumber, body) });
        total += body.length;
      };
      for (const body of initialParts) {
        await upload(body);
      }
      for await (const body of rest) {
        await upload(body);
      }
    } catch (err) {
      await this.abortMultipartUpload(key, uploadId).catch(() => undefined);
      throw wrapSourceError(err);
    }

    try {
      const etag = await this.completeMultipartUpload(key, uploadId, parts);
      return { size: total, etag, contentType, lastModified: new Date() };
    } catch (err) {
      if (isAmbiguousCompletion(err)) {
        const verifiedEtag = await this.verifyCompletion(
          key,
          uploadId,
          parts.map((part) => part.etag),
          total
        );
        if (verifiedEtag !== undefined) {
          return { size: total, etag: verifiedEtag, contentType, lastModified: new Date() };
        }
      }
      await this.abortMultipartUpload(key, uploadId).catch(() => undefined);
      throw err;
    }
  }

  /**
   * After an ambiguous Complete failure: the upload counts as completed only when ListParts says
   * the upload is gone and HEAD shows the object with the expected size and exactly the multipart
   * ETag computed from our own part ETags, so another writer's object is never taken as ours.
   * Returns that ETag, or undefined when completion is not proven.
   */
  private async verifyCompletion(
    key: string,
    uploadId: string,
    partEtags: readonly string[],
    size: number
  ): Promise<string | undefined> {
    const expected = expectedMultipartEtag(partEtags);
    if (expected === undefined) {
      return undefined;
    }
    try {
      await this.send({
        method: 'GET',
        key,
        query: [['uploadId', uploadId]],
        payloadHash: EMPTY_PAYLOAD_SHA256,
        replayable: true,
        readBody: true,
      });
      return undefined;
    } catch (err) {
      if (!(err instanceof StorageServiceError && err.code === NO_SUCH_UPLOAD_CODE)) {
        return undefined;
      }
    }
    const head = await this.head(key).catch(() => null);
    if (head?.size === size && head.etag?.toLowerCase() === expected) {
      return expected;
    }
    return undefined;
  }

  private async createMultipartUpload(key: string, contentType: string): Promise<string> {
    const { text } = await this.send({
      method: 'POST',
      key,
      query: [['uploads', '']],
      headers: { 'content-type': contentType },
      payloadHash: EMPTY_PAYLOAD_SHA256,
      // Not idempotent: a replay could open a second, orphaned upload.
      replayable: false,
      readBody: true,
    });
    const uploadId = text ? readXmlElement(text, 'UploadId') : undefined;
    if (!uploadId) {
      throw new StorageServiceError('CreateMultipartUpload response has no UploadId', PROVIDER, { retryable: false });
    }
    return uploadId;
  }

  private async uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer): Promise<string> {
    const { res } = await this.send({
      method: 'PUT',
      key,
      query: [
        ['partNumber', String(partNumber)],
        ['uploadId', uploadId],
      ],
      body,
      payloadHash: sha256Hex(body),
      replayable: true,
    });
    const etag = res.headers.get('etag');
    if (!etag) {
      throw new StorageServiceError(`UploadPart ${partNumber} response has no ETag`, PROVIDER, { retryable: false });
    }
    return etag;
  }

  private async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<string> {
    const xml =
      '<CompleteMultipartUpload>' +
      parts
        .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXmlText(part.etag)}</ETag></Part>`)
        .join('') +
      '</CompleteMultipartUpload>';
    const body = Buffer.from(xml, 'utf-8');
    const { text } = await this.send({
      method: 'POST',
      key,
      query: [['uploadId', uploadId]],
      headers: { 'content-type': 'application/xml' },
      body,
      payloadHash: sha256Hex(body),
      replayable: true,
      readBody: true,
    });
    const etag = text && hasXmlOpenTag(text, 'CompleteMultipartUploadResult') ? readXmlElement(text, 'ETag') : undefined;
    if (!etag) {
      throw new StorageServiceError(
        'CompleteMultipartUpload answered without a result ETag; completion is unconfirmed',
        PROVIDER,
        { code: UNCONFIRMED_COMPLETION_CODE, retryable: false }
      );
    }
    return etag.replace(/"/g, '');
  }

  private async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.send({
      method: 'DELETE',
      key,
      query: [['uploadId', uploadId]],
      payloadHash: EMPTY_PAYLOAD_SHA256,
      replayable: true,
      allowNotFound: true,
    });
  }
}
