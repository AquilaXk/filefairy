import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { Readable, type Transform } from 'node:stream';
import { NextResponse } from 'next/server';

const zstdCompressAsync = promisify(zlib.zstdCompress);
const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

/** Supported HTTP content codings in server preference order for equal q-values. */
export type ContentEncoding = 'zstd' | 'br' | 'gzip';

export interface AcceptEncodingNegotiation {
  encoding: ContentEncoding | null;
  identityAcceptable: boolean;
}

/** Minimum uncompressed representation size eligible for HTTP response compression. */
export const MIN_COMPRESS_BYTES = 1024;

/** Hard fail-closed bounds on client-supplied `Accept-Encoding` headers. */
const MAX_ACCEPT_ENCODING_LENGTH = 1024;
const MAX_ACCEPT_ENCODING_ITEMS = 32;

const ZSTD_COMPRESSION_LEVEL = 3;
const BROTLI_COMPRESSION_QUALITY = 4;
const GZIP_COMPRESSION_LEVEL = 5;

const SERVER_PREFERENCE: readonly ContentEncoding[] = ['zstd', 'br', 'gzip'];

/** Explicit allowlist of compressible non-`text/*` MIME types produced by conversions and API routes. */
const COMPRESSIBLE_EXACT_MIMES: ReadonlySet<string> = new Set([
  'application/json',
  'application/ld+json',
  'application/problem+json',
  'application/manifest+json',
  'application/xml',
  'application/xhtml+xml',
  'application/alto+xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/mathml+xml',
  'application/svg+xml',
  'application/javascript',
  'application/ecmascript',
  'application/x-javascript',
  'application/rtf',
  'application/x-rtf',
  'application/postscript',
  'application/eps',
  'application/x-eps',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/ndjson',
  'application/x-ndjson',
  'application/sql',
  'application/x-tex',
  'application/x-latex',
  'application/dxf',
  'application/x-dxf',
  'application/step',
  'application/iges',
  'application/sla',
  'application/vnd.ms-fontobject',
  'application/x-font-ttf',
  'application/x-font-otf',
  'image/svg+xml',
  'image/bmp',
  'image/x-ms-bmp',
  'image/x-portable-bitmap',
  'image/x-portable-graymap',
  'image/x-portable-pixmap',
  'image/x-portable-anymap',
  'image/vnd.dxf',
  'image/x-xbitmap',
  'image/x-xpixmap',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/aiff',
  'audio/x-aiff',
  'audio/basic',
  'audio/midi',
  'audio/x-midi',
  'font/ttf',
  'font/otf',
  'font/sfnt',
  'model/obj',
  'model/stl',
  'model/gltf+json',
  'model/vrml',
  'model/x3d+xml',
  'model/step',
  'model/iges',
]);

/** Extracts normalized MIME essence (`type/subtype`) without parameters. */
function normalizeMimeEssence(contentType: string | null | undefined): string {
  if (!contentType) return '';
  const semi = contentType.indexOf(';');
  const essence = semi >= 0 ? contentType.slice(0, semi) : contentType;
  return essence.trim().toLowerCase();
}

/**
 * Returns true only for uncompressed or text-structured representations where HTTP compression
 * produces meaningful wire savings. Already-compressed media, archives, documents (PDF/OOXML/EPUB),
 * WOFF2 fonts, and opaque binary (`application/octet-stream`) return false so zero CPU is wasted.
 */
export function isCompressibleMimeType(contentType: string | null | undefined): boolean {
  const mime = normalizeMimeEssence(contentType);
  if (!mime) return false;
  if (mime.startsWith('text/')) return true;
  if (COMPRESSIBLE_EXACT_MIMES.has(mime)) return true;
  if (mime.includes('zip') || mime.includes('compressed')) return false;
  return mime.endsWith('+json') || mime.endsWith('+xml');
}

/** Parses an RFC 9110 §12.4.2 quality value (`0`, `0.xxx`, `1`, `1.0..1.000`); returns -1 if invalid. */
function parseQualityValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/.test(trimmed)) return -1;
  return Number(trimmed);
}

/** Parses one `coding [; q=weight]` item from `Accept-Encoding`; returns null when malformed. */
function parseAcceptEncodingEntry(rawItem: string): { coding: string; q: number } | null {
  const trimmed = rawItem.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(';');
  const rawCoding = parts[0].trim().toLowerCase();
  if (!rawCoding || !/^[a-z0-9*._-]+$/.test(rawCoding)) return null;
  const coding = rawCoding === 'x-gzip' ? 'gzip' : rawCoding;

  let q = 1;
  for (let i = 1; i < parts.length; i++) {
    const param = parts[i].trim();
    if (!param) continue;
    const eq = param.indexOf('=');
    if (eq <= 0) return null;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key === 'q') {
      const parsed = parseQualityValue(param.slice(eq + 1));
      if (parsed < 0) return null;
      q = parsed;
    }
  }
  return { coding, q };
}

/**
 * Negotiates `Content-Encoding` from an `Accept-Encoding` header per RFC 9110 §12.5.3.
 * Bounds header length and token count fail-closed and reports whether `identity` remains acceptable.
 */
export function parseAcceptEncoding(header: string | null | undefined): AcceptEncodingNegotiation {
  if (!header) return { encoding: null, identityAcceptable: true };
  if (header.length > MAX_ACCEPT_ENCODING_LENGTH) {
    return { encoding: null, identityAcceptable: true };
  }

  const rawItems = header.split(',');
  if (rawItems.length > MAX_ACCEPT_ENCODING_ITEMS) {
    return { encoding: null, identityAcceptable: true };
  }

  const weights = new Map<string, number>();
  for (const item of rawItems) {
    const parsed = parseAcceptEncodingEntry(item);
    if (!parsed) continue;
    const prev = weights.get(parsed.coding);
    if (prev === undefined || parsed.q > prev) {
      weights.set(parsed.coding, parsed.q);
    }
  }

  const wildcardQ = weights.get('*');
  const identityQ = weights.get('identity') ?? (wildcardQ === 0 ? 0 : 1);
  const identityAcceptable = identityQ > 0;

  let bestEncoding: ContentEncoding | null = null;
  let bestQ = 0;

  for (const candidate of SERVER_PREFERENCE) {
    const explicit = weights.get(candidate);
    if (explicit !== undefined && explicit > bestQ) {
      bestEncoding = candidate;
      bestQ = explicit;
    }
  }

  if (bestEncoding === null && wildcardQ !== undefined && wildcardQ > 0) {
    const gzipExplicit = weights.get('gzip');
    if (gzipExplicit === undefined) {
      bestEncoding = 'gzip';
      bestQ = wildcardQ;
    }
  }

  // If the client prefers uncompressed `identity` strictly over the best supported coding, serve identity.
  if (bestEncoding !== null && identityAcceptable && weights.has('identity') && identityQ > bestQ) {
    return { encoding: null, identityAcceptable: true };
  }

  return { encoding: bestEncoding, identityAcceptable };
}

/** Selects the highest-priority supported content coding for `Accept-Encoding`, or null for identity. */
export function negotiateContentEncoding(header: string | null | undefined): ContentEncoding | null {
  return parseAcceptEncoding(header).encoding;
}

/**
 * Converts a strong or weak ETag into an encoding-specific weak validator per RFC 9110 §8.8.3.2 & §12.5.3.
 * Example: `"abc123"` + `'br'` -> `W/"abc123-br"`.
 */
export function weakEncodingEtag(etag: string, encoding: ContentEncoding): string {
  const trimmed = etag.trim();
  const withoutWeak = trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
  const inner = withoutWeak.startsWith('"') && withoutWeak.endsWith('"') && withoutWeak.length >= 2
    ? withoutWeak.slice(1, -1)
    : withoutWeak;
  return `W/"${inner}-${encoding}"`;
}

/** Appends a header field name to `Vary` without duplicates (case-insensitive), preserving `*`. */
export function appendVaryHeader(existing: string | null | undefined, token: string): string {
  if (!existing || !existing.trim()) return token;
  const tokens = existing
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.includes('*')) return '*';
  const lowerTarget = token.toLowerCase();
  if (tokens.some((part) => part.toLowerCase() === lowerTarget)) {
    return tokens.join(', ');
  }
  return [...tokens, token].join(', ');
}

/** Returns true when `Cache-Control` carries the `no-transform` directive (RFC 9111 §5.2.2.6). */
export function hasNoTransformDirective(cacheControl: string | null | undefined): boolean {
  if (!cacheControl) return false;
  return /(?:^|,)\s*no-transform(?:\s*=|\s*,|\s*$)/i.test(cacheControl);
}

/** Zero-copy view of a Node `Buffer` as `Uint8Array<ArrayBuffer>` for Web `Response` bodies. */
export function bufferToBodyInit(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return new Uint8Array(buf);
}

/** Creates a Node `Transform` stream for the selected content encoding with low-latency dynamic HTTP settings. */
export function createCompressionTransform(encoding: ContentEncoding, sizeHint?: number): Transform {
  if (encoding === 'zstd') {
    return zlib.createZstdCompress({
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL,
      },
    });
  }
  if (encoding === 'br') {
    const params: Record<number, number> = {
      [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_COMPRESSION_QUALITY,
    };
    if (sizeHint !== undefined && sizeHint > 0) {
      params[zlib.constants.BROTLI_PARAM_SIZE_HINT] = sizeHint;
    }
    return zlib.createBrotliCompress({ params });
  }
  return zlib.createGzip({ level: GZIP_COMPRESSION_LEVEL });
}

/** Compresses a buffer asynchronously on the libuv threadpool for the selected content encoding. */
export async function compressBuffer(input: Buffer, encoding: ContentEncoding): Promise<Buffer> {
  if (encoding === 'zstd') {
    return zstdCompressAsync(input, {
      params: {
        [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL,
      },
    });
  }
  if (encoding === 'br') {
    return brotliCompressAsync(input, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_COMPRESSION_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: input.byteLength,
      },
    });
  }
  return gzipAsync(input, { level: GZIP_COMPRESSION_LEVEL });
}

export interface CompressStreamOptions {
  sizeHint?: number;
  /** Runs once right before closing when the consumer reads the entire compressed stream to EOF without aborting. */
  onComplete?: () => Promise<void>;
}

/**
 * Pipes a Node `Readable` through a streaming compressor into a pull-driven Web `ReadableStream<Uint8Array>`.
 * Destroys both the compressor and the underlying source on cancel or error to prevent file-descriptor leaks.
 */
export function compressReadableStream(
  source: Readable,
  encoding: ContentEncoding,
  options?: CompressStreamOptions
): ReadableStream<Uint8Array> {
  const compressor = createCompressionTransform(encoding, options?.sizeHint);
  const onSourceError = (err: Error) => {
    compressor.destroy(err);
  };
  source.on('error', onSourceError);
  source.pipe(compressor);

  const reader = Readable.toWeb(compressor).getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let cancelled = false;
  let completed = false;

  const cleanupStreams = (): void => {
    source.off('error', onSourceError);
    if (!compressor.destroyed) compressor.destroy();
    if (!source.destroyed) source.destroy();
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (cancelled) return;
          if (next.done) {
            completed = true;
            if (options?.onComplete) {
              await options.onComplete();
            }
            source.off('error', onSourceError);
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        } catch (err) {
          cleanupStreams();
          controller.error(err);
        }
      },
      async cancel(reason) {
        cancelled = true;
        cleanupStreams();
        if (!completed) {
          await reader.cancel(reason).catch(() => undefined);
        }
      },
    },
    { highWaterMark: 0 }
  );
}

export interface CompressionEligibility {
  method?: string;
  status: number;
  contentType: string | null;
  contentEncoding: string | null;
  cacheControl: string | null;
  hasRangeHeader?: boolean;
  byteLength?: number;
}

/** Determines whether an HTTP response is eligible for content-encoding negotiation and `Vary: Accept-Encoding`. */
export function isEligibleForCompression(info: CompressionEligibility): boolean {
  if (info.status !== 200) return false;
  if (info.method?.toUpperCase() === 'HEAD') return false;
  if (info.hasRangeHeader) return false;
  if (info.contentEncoding) return false;
  if (hasNoTransformDirective(info.cacheControl)) return false;
  if (!isCompressibleMimeType(info.contentType)) return false;
  if (info.byteLength !== undefined && info.byteLength < MIN_COMPRESS_BYTES) return false;
  return true;
}

function parseDeclaredContentLength(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

/**
 * Compresses a buffered HTTP response according to the request's `Accept-Encoding` header.
 * Preserves uncompressed responses when ineligible, below `MIN_COMPRESS_BYTES`, or when compression
 * does not shrink the payload. Always sets `Vary: Accept-Encoding` on compressible representations.
 */
export async function compressResponse(res: NextResponse | Response, req: Request): Promise<NextResponse | Response> {
  const declaredLength = parseDeclaredContentLength(res.headers.get('content-length'));
  const eligible = isEligibleForCompression({
    method: req.method,
    status: res.status,
    contentType: res.headers.get('content-type'),
    contentEncoding: res.headers.get('content-encoding'),
    cacheControl: res.headers.get('cache-control'),
    hasRangeHeader: req.headers.has('range'),
    byteLength: declaredLength,
  });
  if (!eligible) return res;

  const encoding = negotiateContentEncoding(req.headers.get('accept-encoding'));
  if (!encoding) {
    if (declaredLength === undefined || declaredLength >= MIN_COMPRESS_BYTES) {
      res.headers.set('Vary', appendVaryHeader(res.headers.get('vary'), 'Accept-Encoding'));
    }
    return res;
  }

  const rawBuffer = Buffer.from(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  if (rawBuffer.byteLength < MIN_COMPRESS_BYTES) {
    headers.set('Content-Length', String(rawBuffer.byteLength));
    return new NextResponse(bufferToBodyInit(rawBuffer), { status: res.status, headers });
  }

  headers.set('Vary', appendVaryHeader(headers.get('vary'), 'Accept-Encoding'));
  const compressed = await compressBuffer(rawBuffer, encoding);
  if (compressed.byteLength >= rawBuffer.byteLength) {
    headers.set('Content-Length', String(rawBuffer.byteLength));
    return new NextResponse(bufferToBodyInit(rawBuffer), { status: res.status, headers });
  }

  headers.set('Content-Encoding', encoding);
  headers.set('Content-Length', String(compressed.byteLength));
  const existingEtag = headers.get('etag');
  if (existingEtag) {
    headers.set('ETag', weakEncodingEtag(existingEtag, encoding));
  }
  return new NextResponse(bufferToBodyInit(compressed), { status: res.status, headers });
}
