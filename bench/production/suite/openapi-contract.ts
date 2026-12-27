/**
 * Schemathesis-style OpenAPI 3.1 live contract & boundary conformance suite
 * plus passive `ProbeClient` response schema observer.
 *
 * Reuses the repository's existing MIT contract libraries (`ajv`, `ajv-formats`,
 * `@seriousme/openapi-schema-validator`) to enforce the 4 core Schemathesis checks
 * against live production responses:
 *   1. `not_a_server_error` (`status < 500`)
 *   2. `status_code_conformance` (status declared via exact code, `NXX` range, or `default`)
 *   3. `content_type_conformance` (base media type matches declared response `content`)
 *   4. `response_schema_conformance` (JSON / `+json` body validates against OpenAPI 3.1 schema via Ajv2020)
 */
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { Validator } from '@seriousme/openapi-schema-validator';
import { SERVER_ONLY_KEYWORD } from '../../../src/lib/api/contracts/server-only-options';
import { scrubSecret, type ProbeResponseEvent } from '../client';
import {
  assertCond,
  bodySnippet,
  buildSuiteSummary,
  createScopedSuiteContext,
  governedCall,
  readCreditsRemaining,
  runCase,
} from './helpers';
import type { SuiteCaseResult, SuiteContext, SuiteRunSummary } from './types';

export interface OpenApiSchemaObject {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, OpenApiSchemaObject>>;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly [key: string]: unknown;
}

export interface OpenApiParameterObject {
  readonly $ref?: string;
  readonly name?: string;
  readonly in?: 'query' | 'header' | 'path' | 'cookie' | string;
  readonly required?: boolean;
  readonly schema?: OpenApiSchemaObject;
  readonly description?: string;
}

export interface OpenApiMediaTypeObject {
  readonly schema?: OpenApiSchemaObject;
}

export interface OpenApiResponseObject {
  readonly $ref?: string;
  readonly description?: string;
  readonly content?: Readonly<Record<string, OpenApiMediaTypeObject>>;
  readonly headers?: Readonly<Record<string, unknown>>;
}

export interface OpenApiRequestBodyObject {
  readonly $ref?: string;
  readonly required?: boolean;
  readonly content?: Readonly<Record<string, OpenApiMediaTypeObject>>;
}

export interface OpenApiOperationObject {
  readonly operationId?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
  readonly parameters?: readonly OpenApiParameterObject[];
  readonly requestBody?: OpenApiRequestBodyObject;
  readonly responses: Readonly<Record<string, OpenApiResponseObject>>;
  readonly 'x-internal'?: boolean;
}

export interface OpenApiPathItemObject {
  readonly parameters?: readonly OpenApiParameterObject[];
  readonly get?: OpenApiOperationObject;
  readonly post?: OpenApiOperationObject;
  readonly put?: OpenApiOperationObject;
  readonly patch?: OpenApiOperationObject;
  readonly delete?: OpenApiOperationObject;
  readonly options?: OpenApiOperationObject;
  readonly head?: OpenApiOperationObject;
  readonly trace?: OpenApiOperationObject;
  readonly [key: string]: unknown;
}

export interface OpenApiDocument {
  readonly openapi: string;
  readonly info?: Readonly<Record<string, unknown>>;
  readonly servers?: readonly Readonly<Record<string, unknown>>[];
  readonly security?: readonly Readonly<Record<string, readonly string[]>>[];
  readonly paths: Readonly<Record<string, OpenApiPathItemObject>>;
  readonly webhooks?: Readonly<Record<string, unknown>>;
  readonly components?: {
    readonly schemas?: Readonly<Record<string, OpenApiSchemaObject>>;
    readonly responses?: Readonly<Record<string, OpenApiResponseObject>>;
    readonly parameters?: Readonly<Record<string, OpenApiParameterObject>>;
    readonly requestBodies?: Readonly<Record<string, OpenApiRequestBodyObject>>;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface OpenApiConformanceChecks {
  readonly notServerError: boolean;
  readonly statusCodeConformance: boolean;
  readonly contentTypeConformance: boolean;
  readonly responseSchemaConformance: boolean;
}

export interface OpenApiResponseCheckResult {
  readonly matched: boolean;
  readonly matchedTemplate: string | null;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly valid: boolean;
  readonly checks: OpenApiConformanceChecks;
  readonly errors: readonly string[];
}

export interface ValidateResponseInput {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Buffer | Uint8Array | string | unknown;
  /** When true, indicates binary body bytes were intentionally omitted (e.g. passive observer). */
  readonly bodyOmitted?: boolean;
}

export interface OpenApiViolation {
  readonly method: string;
  readonly path: string;
  readonly matchedTemplate: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly checks: OpenApiConformanceChecks;
  readonly errors: readonly string[];
}

export interface CompiledOpenApiContract {
  readonly spec: OpenApiDocument;
  readonly ajv: Ajv2020;
  readonly specUri: string;
  readonly getValidator: (cacheKey: string, schema: Record<string, unknown>) => ValidateFunction;
}

const OPENAPI_SPEC_URI = 'https://easyconvert.local/openapi-live-contract.json';
const HTTP_METHODS = ['get', 'head', 'options', 'post', 'put', 'patch', 'delete'] as const;
type OpenApiHttpMethod = (typeof HTTP_METHODS)[number];
const HTTP_METHOD_SET: ReadonlySet<string> = new Set(HTTP_METHODS);
const CATCH_ALL_PARAM_NAMES: ReadonlySet<string> = new Set(['key', 'asset']);
const MAX_ERRORS_PER_CHECK = 20;
const MAX_BUFFERED_RESPONSES = 2_000;
const MAX_BUFFERED_JSON_BYTES = 4 * 1024 * 1024;
const ACTIVE_PROBE_TIMEOUT_MS = 25_000;

/** Internal routes intentionally blocked with HTTP 404 by the production nginx edge. */
export const EDGE_ISOLATED_ROUTES: ReadonlySet<string> = new Set([
  '/api/health/live',
  '/api/health/conversion',
  '/api/queue/stats',
]);

/** Rewrites internal `#/...` JSON pointers to point at the registered root OpenAPI document URI. */
function qualifyInternalRefs(node: unknown, specUri: string): unknown {
  if (Array.isArray(node)) return node.map((item) => qualifyInternalRefs(item, specUri));
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === '$ref' && typeof value === 'string' && value.startsWith('#/')) {
      out[key] = `${specUri}${value}`;
    } else {
      out[key] = qualifyInternalRefs(value, specUri);
    }
  }
  return out;
}

/** Resolves a local `#/a/b/c` JSON pointer within `spec`. */
function resolveLocalRef<T>(spec: OpenApiDocument, ref: string): T | null {
  if (!ref.startsWith('#/')) return null;
  const parts = ref
    .slice(2)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor: unknown = spec;
  for (const part of parts) {
    if (cursor === null || typeof cursor !== 'object' || !(part in (cursor as Record<string, unknown>))) {
      return null;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor as T;
}

function derefObject<T extends { readonly $ref?: string }>(spec: OpenApiDocument, obj: T | undefined): T | undefined {
  if (obj === undefined) return undefined;
  let current: T | undefined = obj;
  for (let depth = 0; depth < 8 && current?.$ref; depth++) {
    const resolved: T | null = resolveLocalRef<T>(spec, current.$ref);
    if (!resolved) return current;
    current = resolved;
  }
  return current;
}

/** Compiles an OpenAPI 3.1 document into an Ajv2020-backed response contract validator. */
export function compileOpenApiContract(spec: OpenApiDocument): CompiledOpenApiContract {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    coerceTypes: false,
  });
  addFormats(ajv);
  ajv.addKeyword('x-filefairy-status');
  ajv.addKeyword(SERVER_ONLY_KEYWORD);
  ajv.addSchema({ ...spec, $id: OPENAPI_SPEC_URI });

  const validatorCache = new Map<string, ValidateFunction>();
  return {
    spec,
    ajv,
    specUri: OPENAPI_SPEC_URI,
    getValidator(cacheKey: string, schema: Record<string, unknown>): ValidateFunction {
      const existing = validatorCache.get(cacheKey);
      if (existing) return existing;
      const compiled = ajv.compile(qualifyInternalRefs(schema, OPENAPI_SPEC_URI) as Record<string, unknown>);
      validatorCache.set(cacheKey, compiled);
      return compiled;
    },
  };
}

/** Strips query string, hash fragment, and trailing slash (except root `/`). */
export function normalizeRequestPath(requestPath: string): string {
  const withoutHash = requestPath.split('#', 1)[0] ?? requestPath;
  const withoutQuery = withoutHash.split('?', 1)[0] ?? withoutHash;
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.replace(/\/+$/, '') || '/';
  }
  return withoutQuery || '/';
}

function isTemplateParamSegment(segment: string): string | null {
  if (segment.startsWith('{') && segment.endsWith('}') && segment.length > 2) {
    return segment.slice(1, -1);
  }
  return null;
}

/**
 * Matches a concrete request URL path (stripping query strings) to the most specific
 * OpenAPI path template in `spec.paths`.
 *
 * Precedence:
 *   1. Exact static path key match
 *   2. Exact segment-count match with more static segments (and earlier static positions) winning over `{param}`
 *   3. Multi-segment catch-all tail match (`{key}` / `{asset}`, e.g. `/api/storage/file/{key}`)
 */
export function matchOpenApiPath(spec: OpenApiDocument, requestPath: string): string | null {
  const normalized = normalizeRequestPath(requestPath);
  if (Object.hasOwn(spec.paths, normalized)) {
    return normalized;
  }

  const reqSegments = normalized.split('/').filter(Boolean);
  if (reqSegments.length === 0) return null;

  interface MatchCandidate {
    readonly template: string;
    readonly catchAll: boolean;
    readonly staticCount: number;
    readonly staticMask: string;
  }

  let best: MatchCandidate | null = null;

  const isBetter = (candidate: MatchCandidate, current: MatchCandidate | null): boolean => {
    if (current === null) return true;
    if (candidate.catchAll !== current.catchAll) return !candidate.catchAll;
    if (candidate.staticCount !== current.staticCount) return candidate.staticCount > current.staticCount;
    if (candidate.staticMask !== current.staticMask) return candidate.staticMask > current.staticMask;
    return candidate.template < current.template;
  };

  for (const template of Object.keys(spec.paths)) {
    const tplSegments = normalizeRequestPath(template).split('/').filter(Boolean);

    if (tplSegments.length === reqSegments.length) {
      let matched = true;
      let staticCount = 0;
      let staticMask = '';
      for (let i = 0; i < tplSegments.length; i++) {
        const tplSeg = tplSegments[i];
        const paramName = isTemplateParamSegment(tplSeg);
        if (paramName !== null) {
          if (reqSegments[i].length === 0) {
            matched = false;
            break;
          }
          staticMask += '0';
        } else if (tplSeg === reqSegments[i]) {
          staticCount += 1;
          staticMask += '1';
        } else {
          matched = false;
          break;
        }
      }
      if (matched) {
        const candidate: MatchCandidate = { template, catchAll: false, staticCount, staticMask };
        if (isBetter(candidate, best)) best = candidate;
      }
      continue;
    }

    // Multi-segment catch-all route match (e.g. /api/storage/file/{key} matching /api/storage/file/results/a/b.pdf)
    if (tplSegments.length > 0 && reqSegments.length > tplSegments.length) {
      const tailParam = isTemplateParamSegment(tplSegments[tplSegments.length - 1]);
      if (tailParam !== null && CATCH_ALL_PARAM_NAMES.has(tailParam)) {
        let matched = true;
        let staticCount = 0;
        let staticMask = '';
        for (let i = 0; i < tplSegments.length - 1; i++) {
          const tplSeg = tplSegments[i];
          const paramName = isTemplateParamSegment(tplSeg);
          if (paramName !== null) {
            staticMask += '0';
          } else if (tplSeg === reqSegments[i]) {
            staticCount += 1;
            staticMask += '1';
          } else {
            matched = false;
            break;
          }
        }
        if (matched) {
          const candidate: MatchCandidate = { template, catchAll: true, staticCount, staticMask };
          if (isBetter(candidate, best)) best = candidate;
        }
      }
    }
  }

  return best?.template ?? null;
}

/** Extracts normalized lowercase base media type (e.g. `"application/problem+json; charset=utf-8"` -> `"application/problem+json"`). */
export function normalizeMediaType(contentType: string | null | undefined): string {
  if (!contentType) return '';
  const semi = contentType.indexOf(';');
  return (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
}

export function isJsonMediaType(mediaType: string): boolean {
  const base = normalizeMediaType(mediaType);
  return base === 'application/json' || base === 'application/problem+json' || base.endsWith('+json');
}

/**
 * Matches a response base media type against declared OpenAPI Response `content` keys
 * using RFC 9110 §12.5.1 / OpenAPI 3.1 §4.7.15 3-tier specificity regardless of key order:
 *   1. Exact `type/subtype`
 *   2. Type wildcard (`type` slash `*`)
 *   3. Catch-all wildcard (`*` slash `*`)
 */
export function matchDeclaredMediaType(
  content: Readonly<Record<string, OpenApiMediaTypeObject>>,
  actualBase: string
): { readonly key: string; readonly media: OpenApiMediaTypeObject } | null {
  const normalizedActual = normalizeMediaType(actualBase);
  if (!normalizedActual) return null;
  const entries = Object.entries(content);
  for (const [key, media] of entries) {
    if (normalizeMediaType(key) === normalizedActual) {
      return { key, media };
    }
  }
  const actualSlash = normalizedActual.indexOf('/');
  if (actualSlash > 0) {
    const typeWildcard = `${normalizedActual.slice(0, actualSlash)}/*`;
    for (const [key, media] of entries) {
      if (normalizeMediaType(key) === typeWildcard) {
        return { key, media };
      }
    }
  }
  for (const [key, media] of entries) {
    if (normalizeMediaType(key) === '*/*') {
      return { key, media };
    }
  }
  return null;
}

function findDeclaredResponse(
  spec: OpenApiDocument,
  responses: Readonly<Record<string, OpenApiResponseObject>>,
  status: number
): { readonly key: string; readonly response: OpenApiResponseObject } | null {
  const exactKey = String(status);
  if (Object.hasOwn(responses, exactKey)) {
    const resolved = derefObject(spec, responses[exactKey]);
    if (resolved) return { key: exactKey, response: resolved };
  }
  const rangeUpper = `${Math.floor(status / 100)}XX`;
  const rangeLower = `${Math.floor(status / 100)}xx`;
  if (Object.hasOwn(responses, rangeUpper)) {
    const resolved = derefObject(spec, responses[rangeUpper]);
    if (resolved) return { key: rangeUpper, response: resolved };
  }
  if (Object.hasOwn(responses, rangeLower)) {
    const resolved = derefObject(spec, responses[rangeLower]);
    if (resolved) return { key: rangeLower, response: resolved };
  }
  if (Object.hasOwn(responses, 'default')) {
    const resolved = derefObject(spec, responses.default);
    if (resolved) return { key: 'default', response: resolved };
  }
  return null;
}

function measureBodyLength(body: unknown): number {
  if (body === undefined || body === null) return 0;
  if (Buffer.isBuffer(body)) return body.byteLength;
  if (body instanceof Uint8Array) return body.byteLength;
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  return 1;
}

function parseJsonBody(body: unknown): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  if (Buffer.isBuffer(body)) {
    const text = body.toString('utf8');
    if (text.trim().length === 0) return { ok: false, error: 'empty JSON body' };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (body instanceof Uint8Array) {
    const text = Buffer.from(body).toString('utf8');
    if (text.trim().length === 0) return { ok: false, error: 'empty JSON body' };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (typeof body === 'string') {
    if (body.trim().length === 0) return { ok: false, error: 'empty JSON body' };
    try {
      return { ok: true, value: JSON.parse(body) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true, value: body };
}

/**
 * Validates an HTTP response against a compiled OpenAPI 3.1 contract using the 4 Schemathesis
 * conformance checks: `not_a_server_error`, `status_code_conformance`, `content_type_conformance`,
 * and `response_schema_conformance`.
 */
export function validateResponseAgainstOpenApi(
  contract: CompiledOpenApiContract,
  opts: ValidateResponseInput
): OpenApiResponseCheckResult {
  const methodUpper = opts.method.toUpperCase();
  const methodLower = methodUpper.toLowerCase();
  const matchedTemplate = matchOpenApiPath(contract.spec, opts.path);

  if (matchedTemplate === null || !HTTP_METHOD_SET.has(methodLower)) {
    return {
      matched: false,
      matchedTemplate,
      method: methodUpper,
      path: opts.path,
      status: opts.status,
      contentType: opts.contentType,
      valid: true,
      checks: {
        notServerError: opts.status < 500,
        statusCodeConformance: true,
        contentTypeConformance: true,
        responseSchemaConformance: true,
      },
      errors: [],
    };
  }

  const pathItem = contract.spec.paths[matchedTemplate];
  const op = pathItem?.[methodLower as OpenApiHttpMethod];
  if (!op || !op.responses) {
    return {
      matched: false,
      matchedTemplate,
      method: methodUpper,
      path: opts.path,
      status: opts.status,
      contentType: opts.contentType,
      valid: true,
      checks: {
        notServerError: opts.status < 500,
        statusCodeConformance: true,
        contentTypeConformance: true,
        responseSchemaConformance: true,
      },
      errors: [],
    };
  }

  const errors: string[] = [];

  // Check 1: not_a_server_error
  const notServerError = opts.status < 500;
  if (!notServerError) {
    errors.push(`not_a_server_error: received HTTP ${opts.status} (>= 500)`);
  }

  // Check 2: status_code_conformance
  const declared = findDeclaredResponse(contract.spec, op.responses, opts.status);
  const statusCodeConformance = declared !== null;
  if (!statusCodeConformance) {
    const declaredKeys = Object.keys(op.responses).sort().join(', ') || '(none)';
    errors.push(`status_code_conformance: HTTP ${opts.status} not declared for ${methodUpper} ${matchedTemplate} (declared: ${declaredKeys})`);
  }

  // Check 3: content_type_conformance
  let contentTypeConformance = true;
  let responseSchemaConformance = true;
  const actualBase = normalizeMediaType(opts.contentType);
  const bodyLength = measureBodyLength(opts.body);
  const allowEmptyBody = methodUpper === 'HEAD' || opts.status === 204 || opts.status === 304;

  if (declared !== null) {
    const contentMap = declared.response.content;
    const declaredMediaKeys = contentMap ? Object.keys(contentMap) : [];
    if (contentMap && declaredMediaKeys.length > 0) {
      if (allowEmptyBody && bodyLength === 0) {
        contentTypeConformance = true;
      } else {
        const matchedMedia = matchDeclaredMediaType(contentMap, actualBase);
        if (matchedMedia === null) {
          contentTypeConformance = false;
          errors.push(
            `content_type_conformance: Content-Type "${actualBase || '(missing)'}" not declared for HTTP ${opts.status} on ${methodUpper} ${matchedTemplate} (declared: ${declaredMediaKeys.join(', ')})`
          );
        } else if (!allowEmptyBody && isJsonMediaType(matchedMedia.key) && matchedMedia.media.schema && opts.bodyOmitted !== true) {
          // Check 4: response_schema_conformance
          const parsed = parseJsonBody(opts.body);
          if (!parsed.ok) {
            responseSchemaConformance = false;
            errors.push(`response_schema_conformance: failed to parse JSON body (${parsed.error})`);
          } else {
            const cacheKey = `${methodLower} ${matchedTemplate} ${declared.key} ${matchedMedia.key}`;
            const validate = contract.getValidator(cacheKey, matchedMedia.media.schema as Record<string, unknown>);
            const validSchema = Boolean(validate(parsed.value));
            if (!validSchema) {
              responseSchemaConformance = false;
              const seen = new Set<string>();
              for (const err of validate.errors ?? []) {
                const detail = `${err.instancePath || '/'} ${err.message ?? err.keyword}`;
                if (!seen.has(detail)) {
                  seen.add(detail);
                  errors.push(`response_schema_conformance: ${detail}`);
                  if (seen.size >= MAX_ERRORS_PER_CHECK) break;
                }
              }
            }
          }
        }
      }
    }
  }

  const valid = notServerError && statusCodeConformance && contentTypeConformance && responseSchemaConformance;
  return {
    matched: true,
    matchedTemplate,
    method: methodUpper,
    path: opts.path,
    status: opts.status,
    contentType: opts.contentType,
    valid,
    checks: {
      notServerError,
      statusCodeConformance,
      contentTypeConformance,
      responseSchemaConformance,
    },
    errors,
  };
}

interface BufferedObservation {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Buffer;
  readonly bodyOmitted: boolean;
}

export interface OpenApiObserverOptions {
  readonly apiKey?: string;
}

/**
 * Passive stateful observer attached to `ProbeClient.onResponse`.
 * Automatically validates every documented response observed across live suites
 * (`discovery`, `convert-deep`, `tools`, `platform`) while scrubbing secrets and
 * never retaining large binary payloads in memory.
 */
export class OpenApiResponseObserver {
  private contract: CompiledOpenApiContract | null;
  private readonly apiKey: string;
  private paused = false;
  private readonly pending: BufferedObservation[] = [];
  private _checkedCount = 0;
  private readonly _matchedOperations = new Set<string>();
  private readonly _violations: OpenApiViolation[] = [];

  constructor(contract?: CompiledOpenApiContract, opts?: OpenApiObserverOptions) {
    this.contract = contract ?? null;
    this.apiKey = opts?.apiKey ?? '';
  }

  get checkedCount(): number {
    return this._checkedCount;
  }

  get matchedOperations(): ReadonlySet<string> {
    return this._matchedOperations;
  }

  get violations(): readonly OpenApiViolation[] {
    return this._violations;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  /** Attaches a compiled OpenAPI contract and immediately validates all buffered observations. */
  attachContract(contract: CompiledOpenApiContract): void {
    this.contract = contract;
    if (this.pending.length === 0) return;
    const batch = this.pending.splice(0, this.pending.length);
    for (const item of batch) {
      this.validateAndRecord(item);
    }
  }

  /** Hook target for `ProbeClient.onResponse`. */
  observe(ev: ProbeResponseEvent): void {
    if (this.paused) return;
    const normalizedPath = normalizeRequestPath(ev.path);
    if (!normalizedPath.startsWith('/api/') || EDGE_ISOLATED_ROUTES.has(normalizedPath)) {
      return;
    }

    const baseMedia = normalizeMediaType(ev.contentType);
    const keepBody = isJsonMediaType(baseMedia) && ev.body.byteLength <= MAX_BUFFERED_JSON_BYTES;
    const entry: BufferedObservation = {
      method: ev.method.toUpperCase(),
      path: ev.path,
      status: ev.status,
      contentType: ev.contentType,
      body: keepBody ? ev.body : Buffer.alloc(0),
      bodyOmitted: !keepBody,
    };

    if (this.contract !== null) {
      this.validateAndRecord(entry);
    } else if (this.pending.length < MAX_BUFFERED_RESPONSES) {
      this.pending.push(entry);
    }
  }

  private validateAndRecord(entry: BufferedObservation): void {
    if (this.contract === null) return;
    const result = validateResponseAgainstOpenApi(this.contract, {
      method: entry.method,
      path: entry.path,
      status: entry.status,
      contentType: entry.contentType,
      body: entry.body,
      bodyOmitted: entry.bodyOmitted,
    });
    if (!result.matched || result.matchedTemplate === null) return;

    this._checkedCount += 1;
    this._matchedOperations.add(`${result.method} ${result.matchedTemplate}`);

    if (!result.valid) {
      this._violations.push({
        method: result.method,
        path: scrubSecret(result.path, this.apiKey),
        matchedTemplate: result.matchedTemplate,
        status: result.status,
        contentType: result.contentType ? scrubSecret(result.contentType, this.apiKey) : null,
        checks: result.checks,
        errors: result.errors.map((e) => scrubSecret(e, this.apiKey)),
      });
    }
  }

  /** Formats passive observation results into a `SuiteCaseResult` for `openapi-contract`. */
  toSuiteCaseResult(durationMs = 0): SuiteCaseResult {
    const summary = `checked=${this._checkedCount} responses across ${this._matchedOperations.size} operations, violations=${this._violations.length}`;
    if (this._violations.length > 0) {
      const preview = this._violations
        .slice(0, 10)
        .map((v) => `${v.method} ${v.matchedTemplate} (HTTP ${v.status}): ${v.errors.join('; ')}`)
        .join(' | ');
      const suffix = this._violations.length > 10 ? ` (+${this._violations.length - 10} more)` : '';
      return {
        suite: 'openapi-contract',
        id: 'openapi-passive-observed-responses',
        title: 'Passive OpenAPI response schema validation across observed live responses',
        status: 'fail',
        durationMs: Math.round(durationMs),
        validation: scrubSecret(summary, this.apiKey),
        error: scrubSecret(`${preview}${suffix}`, this.apiKey),
      };
    }
    return {
      suite: 'openapi-contract',
      id: 'openapi-passive-observed-responses',
      title: 'Passive OpenAPI response schema validation across observed live responses',
      status: 'pass',
      durationMs: Math.round(durationMs),
      validation: scrubSecret(summary, this.apiKey),
      ...(this._checkedCount === 0
        ? { detail: 'No prior suite responses were observed before openapi-contract ran' }
        : {}),
    };
  }
}

// ---- Active Safe Boundary & Negative Contract Probing ---------------------------------------------------------------

/**
 * Returns a non-null safety skip reason for operations that must NEVER be mutated or
 * destructively probed on production, plus nginx edge-isolated internal routes.
 */
export function getActiveProbeSafetySkipReason(pathTemplate: string, method: string): string | null {
  const m = method.toLowerCase();
  if (EDGE_ISOLATED_ROUTES.has(pathTemplate)) {
    return 'nginx edge-isolated internal route';
  }
  if (pathTemplate === '/api/auth' || pathTemplate.startsWith('/api/auth/')) {
    return 'safety-skip: auth route';
  }
  if (pathTemplate === '/api/billing' || pathTemplate.startsWith('/api/billing/')) {
    return 'safety-skip: billing route';
  }
  if (pathTemplate === '/api/account' || pathTemplate.startsWith('/api/account/')) {
    return 'safety-skip: account route';
  }
  if (pathTemplate === '/api/keys' && m !== 'get') {
    return 'safety-skip: API key creation mutation';
  }
  if (pathTemplate.startsWith('/api/keys/{')) {
    return 'safety-skip: API key mutation/rotation';
  }
  return null;
}

function collectOperationParameters(
  spec: OpenApiDocument,
  pathItem: OpenApiPathItemObject,
  op: OpenApiOperationObject
): OpenApiParameterObject[] {
  const combined = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])];
  const resolved: OpenApiParameterObject[] = [];
  for (const param of combined) {
    const deref = derefObject(spec, param);
    if (deref) resolved.push(deref);
  }
  return resolved;
}

function operationRequiresAuth(spec: OpenApiDocument, op: OpenApiOperationObject): boolean {
  const security = op.security !== undefined ? op.security : spec.security;
  if (!security || security.length === 0) return false;
  return !security.some((entry) => Object.keys(entry).length === 0);
}

function operationRequiresAdminScope(spec: OpenApiDocument, op: OpenApiOperationObject): boolean {
  const security = op.security !== undefined ? op.security : spec.security;
  if (!security || security.length === 0) return false;
  return security.some((entry) =>
    Object.values(entry).some((scopes) => Array.isArray(scopes) && scopes.includes('*'))
  );
}

function instantiatePathTemplate(pathTemplate: string): { readonly path: string; readonly hasParams: boolean } {
  let hasParams = false;
  const instantiated = pathTemplate.replace(/\{([^}]+)\}/g, (_match, rawName: string) => {
    hasParams = true;
    const name = rawName.trim();
    if (name === 'hash') return '0'.repeat(64);
    if (name === 'key') return 'results/qa-nonexistent-0000.bin';
    if (name === 'nodeId') return 'qa-nonexistent-node-0000';
    return 'qa-nonexistent-0000';
  });
  return { path: instantiated, hasParams };
}

export interface ActiveProbeSpec {
  readonly label: string;
  readonly method: string;
  readonly path: string;
  readonly auth: boolean;
  readonly allowAuthFailure: boolean;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly expectNon2xx: boolean;
}

function requestBodySupportsMedia(
  spec: OpenApiDocument,
  op: OpenApiOperationObject,
  mediaPrefix: string
): boolean {
  const rb = derefObject(spec, op.requestBody);
  if (!rb?.content) return false;
  return Object.keys(rb.content).some((key) => normalizeMediaType(key).startsWith(mediaPrefix));
}

function requestBodyAllowsEmptyJsonCreation(spec: OpenApiDocument, op: OpenApiOperationObject): boolean {
  const rb = derefObject(spec, op.requestBody);
  const jsonSchema = derefObject(spec, rb?.content?.['application/json']?.schema);
  if (!jsonSchema) return false;
  if (Array.isArray(jsonSchema.required) && jsonSchema.required.length > 0) return false;
  // Special case: schemas with `anyOf`/`oneOf` constraints or explicit endpoint/apiKey requirement reject `{}`
  if (Array.isArray(jsonSchema.anyOf) || Array.isArray(jsonSchema.oneOf)) return false;
  return rb?.required !== true;
}

function hasTusResumableHeader(params: readonly OpenApiParameterObject[]): boolean {
  return params.some((p) => p.in === 'header' && p.name?.toLowerCase() === 'tus-resumable');
}

export function buildSafeBoundaryProbes(
  spec: OpenApiDocument,
  pathTemplate: string,
  pathItem: OpenApiPathItemObject,
  method: OpenApiHttpMethod,
  op: OpenApiOperationObject
): ActiveProbeSpec[] {
  const methodUpper = method.toUpperCase();
  const params = collectOperationParameters(spec, pathItem, op);
  const requiresAuth = operationRequiresAuth(spec, op);
  const requiresAdmin = operationRequiresAdminScope(spec, op);
  const { path: concretePath, hasParams } = instantiatePathTemplate(pathTemplate);
  const isTus = hasTusResumableHeader(params);
  const tusHeaders = isTus ? { 'tus-resumable': '1.0.0' } : undefined;
  const probes: ActiveProbeSpec[] = [];

  if (method === 'get' || method === 'head' || method === 'options') {
    if (!hasParams) {
      // Valid safe baseline
      probes.push({
        label: 'baseline',
        method: methodUpper,
        path: concretePath,
        auth: requiresAuth,
        allowAuthFailure: requiresAdmin,
        ...(tusHeaders ? { headers: tusHeaders } : {}),
        expectNon2xx: false,
      });

      // Unauthenticated 401 conformance when protected
      if (requiresAuth) {
        probes.push({
          label: 'unauth',
          method: methodUpper,
          path: concretePath,
          auth: false,
          allowAuthFailure: true,
          ...(tusHeaders ? { headers: tusHeaders } : {}),
          expectNon2xx: true,
        });
      }

      // Boundary / invalid query parameters derived from OpenAPI schema
      const queryParams = params.filter((p) => p.in === 'query' && typeof p.name === 'string');
      let queryProbesAdded = 0;
      for (const qp of queryParams) {
        if (queryProbesAdded >= 2) break;
        const name = qp.name!;
        const schema = derefObject(spec, qp.schema);
        if (Array.isArray(schema?.enum) && schema.enum.length > 0) {
          probes.push({
            label: `bad-enum(${name})`,
            method: methodUpper,
            path: `${concretePath}?${encodeURIComponent(name)}=qa_invalid_enum_0000`,
            auth: requiresAuth,
            allowAuthFailure: requiresAdmin,
            expectNon2xx: false,
          });
          queryProbesAdded += 1;
        } else if (
          name === 'limit' ||
          schema?.type === 'integer' ||
          schema?.type === 'number'
        ) {
          probes.push({
            label: `boundary-zero(${name})`,
            method: methodUpper,
            path: `${concretePath}?${encodeURIComponent(name)}=0`,
            auth: requiresAuth,
            allowAuthFailure: requiresAdmin,
            expectNon2xx: false,
          });
          probes.push({
            label: `boundary-nan(${name})`,
            method: methodUpper,
            path: `${concretePath}?${encodeURIComponent(name)}=abc`,
            auth: requiresAuth,
            allowAuthFailure: requiresAdmin,
            expectNon2xx: false,
          });
          queryProbesAdded += 2;
        }
      }
    } else {
      // Nonexistent path parameter lookup (safe read -> 404/400)
      probes.push({
        label: 'nonexistent-id',
        method: methodUpper,
        path: concretePath,
        auth: requiresAuth,
        allowAuthFailure: requiresAdmin,
        ...(tusHeaders ? { headers: tusHeaders } : {}),
        expectNon2xx: true,
      });
      if (isTus) {
        probes.push({
          label: 'missing-tus-header',
          method: methodUpper,
          path: concretePath,
          auth: requiresAuth,
          allowAuthFailure: requiresAdmin,
          expectNon2xx: true,
        });
      }
      if (requiresAuth) {
        probes.push({
          label: 'unauth',
          method: methodUpper,
          path: concretePath,
          auth: false,
          allowAuthFailure: true,
          ...(tusHeaders ? { headers: tusHeaders } : {}),
          expectNon2xx: true,
        });
      }
    }
    return probes;
  }

  // Mutating methods (POST, PUT, PATCH, DELETE): strictly fail-closed negative boundary probes!
  if (requiresAuth) {
    probes.push({
      label: 'unauth',
      method: methodUpper,
      path: concretePath,
      auth: false,
      allowAuthFailure: true,
      headers: { ...(tusHeaders ?? {}), 'content-type': 'application/json' },
      ...(method !== 'delete' ? { body: '{}' } : {}),
      expectNon2xx: true,
    });
  }

  if (method === 'delete') {
    // Only send an authenticated DELETE when a synthetic nonexistent path parameter (`{id}`, `{hash}`, `{key}`)
    // guarantees no real collection/resource can be purged even if run with an admin-scoped key.
    if (hasParams) {
      probes.push({
        label: 'nonexistent-id',
        method: 'DELETE',
        path: concretePath,
        auth: requiresAuth,
        allowAuthFailure: requiresAdmin,
        ...(tusHeaders ? { headers: tusHeaders } : {}),
        expectNon2xx: true,
      });
      if (isTus) {
        probes.push({
          label: 'missing-tus-header',
          method: 'DELETE',
          path: concretePath,
          auth: requiresAuth,
          allowAuthFailure: requiresAdmin,
          expectNon2xx: true,
        });
      }
    }
    return probes;
  }

  if (isTus) {
    probes.push({
      label: 'missing-tus-header',
      method: methodUpper,
      path: concretePath,
      auth: requiresAuth,
      allowAuthFailure: requiresAdmin,
      headers: { 'content-type': 'text/plain' },
      body: 'qa-invalid-tus-payload',
      expectNon2xx: true,
    });
    probes.push({
      label: method === 'post' ? 'invalid-upload-length' : 'wrong-content-type',
      method: methodUpper,
      path: concretePath,
      auth: requiresAuth,
      allowAuthFailure: requiresAdmin,
      headers:
        method === 'post'
          ? { 'tus-resumable': '1.0.0', 'upload-length': '0' }
          : { 'tus-resumable': '1.0.0', 'upload-offset': '0', 'content-type': 'text/plain' },
      body: method === 'post' ? '' : 'qa-invalid-tus-chunk',
      expectNon2xx: true,
    });
    return probes;
  }

  // Presigned direct part PUT (signature-authorized, no API key)
  if (method === 'put' && pathTemplate === '/api/v1/uploads/direct/part') {
    probes.push({
      label: 'missing-signature',
      method: 'PUT',
      path: `${concretePath}?uploadId=qa-nonexistent-0000&partNumber=1`,
      auth: false,
      allowAuthFailure: true,
      headers: { 'content-type': 'application/octet-stream' },
      body: 'qa',
      expectNon2xx: true,
    });
    return probes;
  }

  const acceptsJson = requestBodySupportsMedia(spec, op, 'application/json');

  // Malformed JSON payload (always safe & fail-closed)
  if (acceptsJson || !requestBodySupportsMedia(spec, op, 'multipart/')) {
    probes.push({
      label: 'malformed-json',
      method: methodUpper,
      path: concretePath,
      auth: requiresAuth,
      allowAuthFailure: requiresAdmin,
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
      expectNon2xx: true,
    });
  }

  // Empty JSON object `{}` when safe (nonexistent path param OR schema rejects empty object)
  if (acceptsJson && (hasParams || !requestBodyAllowsEmptyJsonCreation(spec, op))) {
    probes.push({
      label: 'empty-json-object',
      method: methodUpper,
      path: concretePath,
      auth: requiresAuth,
      allowAuthFailure: requiresAdmin,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      expectNon2xx: true,
    });
  }

  // Wrong Content-Type: text/plain
  probes.push({
    label: 'wrong-content-type',
    method: methodUpper,
    path: concretePath,
    auth: requiresAuth,
    allowAuthFailure: requiresAdmin,
    headers: { 'content-type': 'text/plain' },
    body: 'qa-invalid-boundary-payload',
    expectNon2xx: true,
  });

  return probes;
}

/** Strips `x-internal: true` operations from a full OpenAPI document for parity comparison with `/api/v1/openapi.json`. */
function projectPublicPaths(fullSpec: OpenApiDocument): Record<string, Record<string, unknown>> {
  const projected: Record<string, Record<string, unknown>> = {};
  for (const [route, item] of Object.entries(fullSpec.paths)) {
    const kept: Record<string, unknown> = {};
    let opCount = 0;
    for (const [key, value] of Object.entries(item)) {
      if (HTTP_METHOD_SET.has(key.toLowerCase())) {
        const op = value as OpenApiOperationObject | undefined;
        if (op && op['x-internal'] !== true) {
          kept[key] = value;
          opCount += 1;
        }
      } else {
        kept[key] = value;
      }
    }
    if (opCount > 0) projected[route] = kept;
  }
  return projected;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Runs the live OpenAPI 3.1 contract & boundary conformance suite:
 *   - Case 1: Live OpenAPI 3.1 spec validation (`@seriousme/openapi-schema-validator`) + parity check
 *   - Case 2..N: Active safe boundary & negative contract probes across all documented `/api/v1/openapi.json` operations
 *   - Zero-credits assertion across all active boundary probes
 *   - Final Case: Passive `OpenApiResponseObserver` schema validation report across earlier suites
 */
export async function runOpenApiContractSuite(
  parentCtx: SuiteContext,
  observer?: OpenApiResponseObserver
): Promise<SuiteRunSummary> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const { scopedCtx: ctx, registry } = createScopedSuiteContext(parentCtx);
  const cases: SuiteCaseResult[] = [];

  let publicSpec: OpenApiDocument | null = null;
  let publicContract: CompiledOpenApiContract | null = null;
  let fullContract: CompiledOpenApiContract | null = null;

  observer?.pause();
  try {
    // Case 1: Fetch live /api/v1/openapi.json & /api/openapi.json, verify consistency, validate via OpenAPI 3.1 schema validator
    cases.push(
      await runCase(
        ctx,
        'openapi-contract',
        'openapi-spec-valid',
        'Live /api/v1/openapi.json & /api/openapi.json valid OpenAPI 3.1 documents',
        async () => {
          const [v1Res, fullRes] = await Promise.all([
            ctx.client.requestJson<OpenApiDocument>({
              method: 'GET',
              path: '/api/v1/openapi.json',
              auth: false,
              timeoutMs: ACTIVE_PROBE_TIMEOUT_MS,
            }),
            ctx.client.requestJson<OpenApiDocument>({
              method: 'GET',
              path: '/api/openapi.json',
              auth: false,
              timeoutMs: ACTIVE_PROBE_TIMEOUT_MS,
            }),
          ]);

          assertCond(
            v1Res.status === 200 && v1Res.json !== null,
            `GET /api/v1/openapi.json failed: HTTP ${v1Res.status} (${v1Res.parseError ?? bodySnippet(v1Res, ctx.apiKey)})`
          );
          assertCond(
            fullRes.status === 200 && fullRes.json !== null,
            `GET /api/openapi.json failed: HTTP ${fullRes.status} (${fullRes.parseError ?? bodySnippet(fullRes, ctx.apiKey)})`
          );

          const v1Doc = v1Res.json;
          const fullDoc = fullRes.json;
          assertCond(v1Doc.openapi === '3.1.0', `Expected /api/v1/openapi.json openapi=3.1.0, got ${v1Doc.openapi}`);
          assertCond(fullDoc.openapi === '3.1.0', `Expected /api/openapi.json openapi=3.1.0, got ${fullDoc.openapi}`);

          // Verify no x-internal operations leak into /api/v1/openapi.json and public projection matches /api/openapi.json
          for (const [route, item] of Object.entries(v1Doc.paths ?? {})) {
            for (const [key, value] of Object.entries(item ?? {})) {
              if (HTTP_METHOD_SET.has(key.toLowerCase())) {
                const op = value as OpenApiOperationObject;
                assertCond(
                  op['x-internal'] !== true,
                  `/api/v1/openapi.json leaked x-internal operation ${key.toUpperCase()} ${route}`
                );
              }
            }
          }
          const projectedPublicPaths = projectPublicPaths(fullDoc);
          const v1PathsKeyCount = Object.keys(v1Doc.paths ?? {}).length;
          const fullPathsKeyCount = Object.keys(fullDoc.paths ?? {}).length;
          const projectedEqual = stableJson(v1Doc.paths) === stableJson(projectedPublicPaths);
          assertCond(
            projectedEqual,
            `/api/v1/openapi.json paths (${v1PathsKeyCount}) diverge from public projection of /api/openapi.json (${Object.keys(projectedPublicPaths).length})`
          );

          // Validate both documents with third-party OpenAPI 3.1 schema validator
          const schemaValidator = new Validator();
          const v1Validation = await schemaValidator.validate(v1Doc);
          assertCond(
            v1Validation.valid === true,
            `/api/v1/openapi.json failed OpenAPI 3.1 validation: ${JSON.stringify(v1Validation.errors ?? []).slice(0, 600)}`
          );

          const fullValidation = await schemaValidator.validate(fullDoc);
          assertCond(
            fullValidation.valid === true,
            `/api/openapi.json failed OpenAPI 3.1 validation: ${JSON.stringify(fullValidation.errors ?? []).slice(0, 600)}`
          );

          publicSpec = v1Doc;
          publicContract = compileOpenApiContract(v1Doc);
          fullContract = compileOpenApiContract(fullDoc);
          observer?.attachContract(fullContract);

          return {
            httpStatus: 200,
            validation: `openapi=3.1.0, publicPaths=${v1PathsKeyCount}, fullPaths=${fullPathsKeyCount}, validator=valid(0 errors)`,
          };
        }
      )
    );

    if (publicSpec !== null && publicContract !== null) {
      const specForProbing: OpenApiDocument = publicSpec;
      const contractForProbing: CompiledOpenApiContract = publicContract;
      const creditsBefore = await readCreditsRemaining(ctx);
      const skippedSafetyOps: string[] = [];

      const sortedPaths = Object.keys(specForProbing.paths).sort();
      for (const pathTemplate of sortedPaths) {
        const pathItem = specForProbing.paths[pathTemplate];
        if (!pathItem) continue;

        for (const method of HTTP_METHODS) {
          const op = pathItem[method];
          if (!op) continue;

          const skipReason = getActiveProbeSafetySkipReason(pathTemplate, method);
          if (skipReason !== null) {
            skippedSafetyOps.push(`${method.toUpperCase()} ${pathTemplate} (${skipReason})`);
            continue;
          }

          const probes = buildSafeBoundaryProbes(specForProbing, pathTemplate, pathItem, method, op);
          const slug = `${method}-${pathTemplate.replace(/^\/+/, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

          cases.push(
            await runCase(
              ctx,
              'openapi-contract',
              `op-${slug}`,
              `Contract & boundary: ${method.toUpperCase()} ${pathTemplate}`,
              async () => {
                const probeSummaries: string[] = [];
                const failures: string[] = [];
                let lastStatus: number | undefined;

                for (const probe of probes) {
                  const reply = await governedCall(
                    ctx,
                    0,
                    () =>
                      ctx.client.requestRaw({
                        method: probe.method,
                        path: probe.path,
                        auth: probe.auth,
                        ...(probe.headers ? { headers: probe.headers } : {}),
                        ...(probe.body !== undefined ? { body: probe.body } : {}),
                        timeoutMs: ACTIVE_PROBE_TIMEOUT_MS,
                      }),
                    { allowAuthFailure: probe.allowAuthFailure }
                  );

                  lastStatus = reply.status;
                  probeSummaries.push(`${probe.label}=${reply.status}`);

                  if (probe.expectNon2xx && reply.status >= 200 && reply.status < 300) {
                    failures.push(
                      `[${probe.label}] negative boundary unexpectedly succeeded with HTTP ${reply.status}`
                    );
                  }

                  const check = validateResponseAgainstOpenApi(contractForProbing, {
                    method: probe.method,
                    path: probe.path,
                    status: reply.status,
                    contentType: reply.headers.get('content-type'),
                    body: reply.body,
                  });

                  if (!check.valid) {
                    failures.push(
                      `[${probe.label} HTTP ${reply.status} ${normalizeMediaType(reply.headers.get('content-type')) || 'no-ct'}] ${check.errors.join('; ')}`
                    );
                  }
                }

                assertCond(failures.length === 0, failures.join(' | '));
                return {
                  ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
                  validation: probeSummaries.join(', '),
                };
              }
            )
          );
        }
      }

      if (skippedSafetyOps.length > 0) {
        cases.push({
          suite: 'openapi-contract',
          id: 'openapi-safety-skips',
          title: 'Production-safety excluded routes (non-mutating guardrail)',
          status: 'pass',
          durationMs: 0,
          validation: `excluded=${skippedSafetyOps.length} operations`,
          detail: skippedSafetyOps.join(', '),
        });
      }

      // Verify 0 credits charged across all active boundary probes
      cases.push(
        await runCase(
          ctx,
          'openapi-contract',
          'openapi-zero-credits',
          'Verify 0 credits charged across all active OpenAPI boundary probes',
          async () => {
            const creditsAfter = await readCreditsRemaining(ctx);
            assertCond(
              creditsBefore !== null && creditsAfter !== null,
              `Could not read credit balance before (${creditsBefore}) or after (${creditsAfter})`
            );
            const delta = creditsBefore - creditsAfter;
            assertCond(
              delta === 0,
              `Expected 0 credits charged across boundary probes, got delta=${delta} (${creditsBefore} -> ${creditsAfter})`
            );
            return {
              httpStatus: 200,
              creditsDelta: delta,
              validation: `before=${creditsBefore}, after=${creditsAfter}, delta=0`,
            };
          }
        )
      );
    }

    // Final case: passive observed responses across earlier suites
    if (observer !== undefined) {
      const passiveResult = observer.toSuiteCaseResult();
      ctx.log(
        `[openapi-contract] ${passiveResult.status.toUpperCase()} ${passiveResult.id} — ${passiveResult.validation ?? ''}${passiveResult.error ? ` | ${passiveResult.error}` : ''}`
      );
      cases.push(passiveResult);
    }
  } finally {
    observer?.resume();
    const cleanupErrors = await registry.runAll(ctx.apiKey, ctx.log);
    if (cleanupErrors.length > 0) {
      return buildSuiteSummary('openapi-contract', startedAt, startedMs, cases, cleanupErrors);
    }
  }

  return buildSuiteSummary('openapi-contract', startedAt, startedMs, cases, []);
}
