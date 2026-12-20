import { LEGAL_DOCUMENTS } from '../../legal/documents';
import { getAppOrigin } from '../../auth/oauth';
import { components } from './components';
import { webhookEvents } from './events';
import { PLAN_FILE_LIMITS_PLACEHOLDER, planFileLimitsText } from './shared';
import { automationPaths } from './paths/automation';
import { billingPaths } from './paths/billing';
import { conversionPaths } from './paths/conversion';
import { internalPaths } from './paths/internal';
import { keyPaths } from './paths/keys';
import { storagePaths } from './paths/storage';
import { signedUrlPaths } from './paths/signed-urls';
import { sandboxPaths } from './paths/sandbox';
import { uploadPaths } from './paths/uploads';
import { webhookPaths } from './paths/webhooks';

function mergePaths(...maps: Array<Record<string, Record<string, unknown>>>): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};
  for (const map of maps) {
    for (const [pathname, operations] of Object.entries(map)) {
      merged[pathname] = { ...(merged[pathname] ?? {}), ...operations };
    }
  }
  return merged;
}

const MAX_CACHED_OPENAPI_ENTRIES = 4;

interface CachedOpenApiBundle {
  readonly fullDoc: ReturnType<typeof createRawOpenApiDocument>;
  readonly fullJson: string;
  publicDoc?: ReturnType<typeof createRawOpenApiDocument>;
  publicJson?: string;
}

const openApiBundleCache = new Map<string, CachedOpenApiBundle>();

function createRawOpenApiDocument(origin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'FileFairy API',
      version: '1.0.0',
      description:
        'Converts files over HTTP: one request for a small file, a job for a large one. Public `/api/v1/*` routes support wildcard CORS for Bearer/API-key requests and return IETF `RateLimit-*` quota headers. Operations marked `x-internal` serve the web application and are excluded from the public `/api/v1/openapi.json` document.',
      termsOfService: new URL(LEGAL_DOCUMENTS.terms.path, origin).href,
      contact: {
        name: 'FileFairy Engineering',
        url: 'https://github.com/AquilaXk/filefairy',
      },
      license: {
        name: 'Apache-2.0',
        url: 'https://www.apache.org/licenses/LICENSE-2.0',
      },
    },
    servers: [
      {
        url: '/',
        description: 'Current Environment Origin',
      },
    ],
    security: [{ ApiKeyAuth: [] }, { BearerAuth: [] }],
    paths: mergePaths(
      conversionPaths,
      automationPaths,
      uploadPaths,
      storagePaths,
      signedUrlPaths,
      sandboxPaths,
      keyPaths,
      billingPaths,
      webhookPaths,
      internalPaths,
    ),
    webhooks: webhookEvents,
    components,
  };
}

/** Cache discriminator for runtime configuration that affects OpenAPI document output. */
export function getOpenApiCacheKey(): string {
  return `${getAppOrigin()}\0${planFileLimitsText()}`;
}

function getCachedOpenApiBundle(): CachedOpenApiBundle {
  const origin = getAppOrigin();
  const limitsText = planFileLimitsText();
  const cacheKey = `${origin}\0${limitsText}`;
  const cached = openApiBundleCache.get(cacheKey);
  if (cached) {
    openApiBundleCache.delete(cacheKey);
    openApiBundleCache.set(cacheKey, cached);
    return cached;
  }

  const raw = createRawOpenApiDocument(origin);
  const fullJson = JSON.stringify(raw).replaceAll(PLAN_FILE_LIMITS_PLACEHOLDER, limitsText);
  const fullDoc = JSON.parse(fullJson) as ReturnType<typeof createRawOpenApiDocument>;
  const bundle: CachedOpenApiBundle = { fullDoc, fullJson };

  if (openApiBundleCache.size >= MAX_CACHED_OPENAPI_ENTRIES) {
    const oldestKey = openApiBundleCache.keys().next().value;
    if (oldestKey !== undefined) openApiBundleCache.delete(oldestKey);
  }
  openApiBundleCache.set(cacheKey, bundle);
  return bundle;
}

/**
 * Builds the OpenAPI 3.1 document, the single source for API reference docs and SDKs. `info.termsOfService` must be an absolute
 * URL (OpenAPI 3.1, Info Object), so it is resolved against the configured public origin, never the request's Host. The plan limits in
 * the descriptions are written when the document is built, so they follow the server's configuration (`planFileLimitsText`).
 */
export function buildOpenApiDocument() {
  return getCachedOpenApiBundle().fullDoc;
}

/** Returns the memoized JSON string for the full OpenAPI 3.1 document. */
export function buildOpenApiJson(): string {
  return getCachedOpenApiBundle().fullJson;
}

const OPENAPI_HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

/**
 * Returns the public-only OpenAPI 3.1 document served at `/api/v1/openapi.json` and `/api/v1/openapi`,
 * stripping operations marked `x-internal: true` and dropping any path item left without public operations.
 */
export function buildPublicOpenApiDocument() {
  const bundle = getCachedOpenApiBundle();
  if (bundle.publicDoc) return bundle.publicDoc;

  const full = bundle.fullDoc;
  const publicPaths: Record<string, Record<string, unknown>> = {};

  for (const [pathname, pathItem] of Object.entries(full.paths)) {
    const filtered: Record<string, unknown> = {};
    let publicOpCount = 0;

    for (const [key, value] of Object.entries(pathItem)) {
      if (OPENAPI_HTTP_METHODS.has(key.toLowerCase())) {
        const isInternal = typeof value === 'object' && value !== null && (value as { 'x-internal'?: unknown })['x-internal'] === true;
        if (!isInternal) {
          filtered[key] = value;
          publicOpCount++;
        }
      } else {
        filtered[key] = value;
      }
    }

    if (publicOpCount > 0) {
      publicPaths[pathname] = filtered;
    }
  }

  bundle.publicDoc = {
    ...full,
    paths: publicPaths,
  };
  return bundle.publicDoc;
}

/** Returns the memoized JSON string for the public-only OpenAPI 3.1 document. */
export function buildPublicOpenApiJson(): string {
  const bundle = getCachedOpenApiBundle();
  if (bundle.publicJson === undefined) {
    bundle.publicJson = JSON.stringify(buildPublicOpenApiDocument());
  }
  return bundle.publicJson;
}
