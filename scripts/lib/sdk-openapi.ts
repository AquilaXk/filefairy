import { normalizePublicOpenApiDocument } from '../../src/lib/api/openapi/normalize';

/**
 * Turns an OpenAPI document into the self-contained public document that both `/api/v1/openapi.json`
 * and the SDK generators read (shared implementation in `src/lib/api/openapi/normalize.ts`).
 */
export function normalizeOpenApiForSdk(document: object): object {
  return normalizePublicOpenApiDocument(document);
}
