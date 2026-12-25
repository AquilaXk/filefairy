import { PHASE_PRODUCTION_SERVER } from 'next/constants.js';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Next.js App Router `sendResponse()` strips `Content-Encoding` from Route Handlers (`FORBIDDEN_HEADERS`),
  // so API route handlers return canonical uncompressed bodies and wire compression is handled by nginx and the edge proxy.
  compress: true,
  // Explicit so API collection routes answer at the bare path without a 308 redirect; the nginx site uses matching
  // non-trailing-slash ^~ locations for /api/v1/signed-urls and /api/v1/watched-sources (tests/oci-deploy.test.ts).
  trailingSlash: false,
  // Next 15 loads src/instrumentation.ts at server start without a flag, so storage misconfiguration stops the server.
  // harfbuzzjs loads its WebAssembly module from beside its own files, so it must not be bundled. tesseract.js starts its
  // worker from a path beside its own files too (src/worker-script/node): bundled, that path points into .next and the
  // OCR worker never starts, so every OCR conversion of the web server waited 60 s and answered 503.
  serverExternalPackages: ['sharp', 'pdfkit', 'harfbuzzjs', 'tesseract.js', 'onnxruntime-node'],
  experimental: {
    // The middleware matches every /api route, and Next.js hands a route only the first 10 MiB of a body that the
    // middleware could read (it ends the body there without an error), so a file past 10 MiB reached no route whole.
    // This is SINGLE_REQUEST_BODY_MAX_BYTES of src/lib/plan-limits.ts (65 MiB: the largest single request, which is
    // also a part of an upload in parts and its framing); tests/next-config-body-limit.test.ts holds the two together.
    middlewareClientMaxBodySize: 65 * 1024 * 1024,
  },
  async headers() {
    return [
      {
        source: '/((?!api/|_assets/).*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(self)' },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/_assets/ocr/:version/:asset+',
        destination: '/api/ocr-assets/:version/:asset+',
      },
    ];
  },
};

/** The legal pages import their Markdown from docs/legal as text (`?raw`, src/lib/legal/texts.ts), as Vite does in the tests. */
function importMarkdownAsText(webpackConfig) {
  webpackConfig.module.rules.push({ resourceQuery: /^\?raw$/, type: 'asset/source' });
  return webpackConfig;
}

// `next start` serves the built output without webpack, so the server phase returns the plain config
// (tests/next-config-runtime-phase.test.ts).
export default async function config(phase) {
  if (phase === PHASE_PRODUCTION_SERVER) return nextConfig;
  return { ...nextConfig, webpack: importMarkdownAsText };
}
