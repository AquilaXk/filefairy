/**
 * CORS and TUS 1.0.0 preflight header helpers for public OpenAPI routes (Fetch Standard / RFC 6454).
 */
import { NextResponse } from 'next/server';
import { LARGEST_PLAN_FILE_BYTES } from '@/lib/plan-limits';

export const V1_CORS_ALLOW_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const V1_CORS_ALLOW_METHODS_HEADER = V1_CORS_ALLOW_METHODS.join(', ');

export const V1_CORS_ALLOW_HEADERS = [
  'Authorization',
  'X-API-Key',
  'Content-Type',
  'Accept',
  'Prefer',
  'Range',
  'If-None-Match',
  'Idempotency-Key',
  'X-Request-Id',
  'X-FileFairy-Region',
  'X-Archive-Filename',
  'X-Archive-Password',
  'Tus-Resumable',
  'Upload-Length',
  'Upload-Offset',
  'Upload-Metadata',
  'Upload-Defer-Length',
  'Upload-Concat',
  'Upload-Checksum',
] as const;
export const V1_CORS_ALLOW_HEADERS_HEADER = V1_CORS_ALLOW_HEADERS.join(', ');

export const V1_CORS_EXPOSE_HEADERS = [
  'RateLimit',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  'RateLimit-Policy',
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'Retry-After',
  'X-Request-Id',
  'Idempotent-Replayed',
  'Preference-Applied',
  'Location',
  'Upload-Offset',
  'Upload-Length',
  'Upload-Metadata',
  'Upload-Expires',
  'Tus-Resumable',
  'Tus-Version',
  'Tus-Extension',
  'Tus-Max-Size',
  'Tus-Checksum-Algorithm',
  'ETag',
  'Accept-Ranges',
  'Content-Range',
  'Content-Disposition',
  'X-Storage-Key',
  'EasyConvert-Storage-Key',
  'X-FileFairy-Cache',
  'X-FileFairy-Region',
  'X-FileFairy-Sandbox',
  'Warning',
  'X-Conversion-Time-Ms',
  'X-Processing-Time-Ms',
  'X-File-Id',
  'X-Engine',
  'X-Engine-Version',
  'X-Engine-Used',
  'X-Fallback-Reason',
  'X-Ocr-Engine',
  'X-Ocr-Confidence',
  'X-Conversion-Warnings',
  'X-Dropped-Streams',
  'X-Source-Frames',
  'X-Frame-Used',
] as const;
export const V1_CORS_EXPOSE_HEADERS_HEADER = V1_CORS_EXPOSE_HEADERS.join(', ');

export const V1_CORS_MAX_AGE_SECONDS = '86400';

export const V1_TUS_RESUMABLE_VERSION = '1.0.0';

export const V1_TUS_CAPABILITY_HEADERS: Readonly<Record<string, string>> = {
  'Tus-Resumable': V1_TUS_RESUMABLE_VERSION,
  'Tus-Version': V1_TUS_RESUMABLE_VERSION,
  'Tus-Extension': 'creation,creation-with-upload,termination,expiration,checksum',
  'Tus-Max-Size': String(LARGEST_PLAN_FILE_BYTES),
  'Tus-Checksum-Algorithm': 'sha256',
};

export function isV1ApiPath(pathname: string): boolean {
  return pathname === '/api/v1' || pathname.startsWith('/api/v1/');
}

/**
 * Matches `/api/v1/*` and all 9 non-`/api/v1/` public OpenAPI routes:
 * `/api/formats`, `/api/storage/file/*`, `/api/keys`, `/api/keys/*`,
 * `/api/webhooks/dlq`, and `/api/webhooks/dlq/*`.
 */
export function isPublicApiCorsPath(pathname: string): boolean {
  return (
    isV1ApiPath(pathname) ||
    pathname === '/api/formats' ||
    pathname.startsWith('/api/storage/file/') ||
    pathname === '/api/keys' ||
    pathname.startsWith('/api/keys/') ||
    pathname === '/api/webhooks/dlq' ||
    pathname.startsWith('/api/webhooks/dlq/')
  );
}

export function isV1TusUploadPath(pathname: string): boolean {
  return (
    pathname === '/api/v1/uploads' ||
    (pathname.startsWith('/api/v1/uploads/') && !pathname.startsWith('/api/v1/uploads/direct'))
  );
}

/**
 * Sets wildcard CORS headers for Bearer/API-key requests without `Access-Control-Allow-Credentials`
 * (RFC 6454 forbids credentials alongside wildcard origins).
 */
export function applyV1CorsHeaders<T extends Response>(response: T): T {
  response.headers.set('Access-Control-Allow-Origin', '*');
  response.headers.set('Access-Control-Expose-Headers', V1_CORS_EXPOSE_HEADERS_HEADER);
  response.headers.delete('Access-Control-Allow-Credentials');
  return response;
}

/** Builds a 204 CORS preflight response for public API paths, preserving TUS headers on `/api/v1/uploads*`. */
export function createV1PreflightResponse(pathname: string): NextResponse {
  const headers = new Headers();
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', V1_CORS_EXPOSE_HEADERS_HEADER);
  headers.set('Access-Control-Max-Age', V1_CORS_MAX_AGE_SECONDS);
  headers.set('Access-Control-Allow-Methods', V1_CORS_ALLOW_METHODS_HEADER);
  headers.set('Access-Control-Allow-Headers', V1_CORS_ALLOW_HEADERS_HEADER);

  if (isV1TusUploadPath(pathname)) {
    for (const [key, value] of Object.entries(V1_TUS_CAPABILITY_HEADERS)) {
      headers.set(key, value);
    }
  }

  headers.delete('Content-Length');
  headers.delete('Content-Type');
  return new NextResponse(null, { status: 204, statusText: 'No Content', headers });
}
