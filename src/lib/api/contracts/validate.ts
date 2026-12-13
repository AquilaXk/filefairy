import Ajv2020 from 'ajv/dist/2020';
import type { AnySchema, ErrorObject, SchemaValidateFunction } from 'ajv/dist/types';
import { NextResponse } from 'next/server';
import { createProblemDetailsResponse, ProblemDetails } from '../problem-details';
import {
  ConversionOptionsSchema,
  PipelineTaskSchema,
  NamedTaskSchema,
  TaskReportSchema,
  GraphNodeReportSchema,
  JobGraphSchema,
  JobCreateRequestSchema,
  ProblemDetailsSchema,
  JobResourceSchema,
  IdempotencyKeyHeaderSchema,
  WebhookSecretRotateRequestSchema,
  WebhookSecretRotateResponseSchema,
  OcrLanguageEntrySchema,
  OcrLanguagesResponseSchema,
} from './schemas';
import { SERVER_ONLY_KEYWORD, SERVER_ONLY_REASON } from './server-only-options';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';

/** Reason named in `invalidParams` for a key that a property copy would turn into an object's prototype. */
export const PROTOTYPE_KEY_REASON = 'prototype_key';

const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const URI_IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const URI_IPV6_GROUP_RE = /^[0-9A-Fa-f]{1,4}$/;
const URI_IPV_FUTURE_RE = /^v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;
const URI_PORT_RE = /^\d*$/;

function isAsciiHex(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function isUnreservedOrSubDelim(code: number): boolean {
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) {
    return true;
  }
  switch (code) {
    case 0x21: // !
    case 0x24: // $
    case 0x26: // &
    case 0x27: // '
    case 0x28: // (
    case 0x29: // )
    case 0x2a: // *
    case 0x2b: // +
    case 0x2c: // ,
    case 0x2d: // -
    case 0x2e: // .
    case 0x3b: // ;
    case 0x3d: // =
    case 0x5f: // _
    case 0x7e: // ~
      return true;
    default:
      return false;
  }
}

function isValidUriComponent(text: string, allowedExtra: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x25) {
      if (i + 2 >= text.length || !isAsciiHex(text.charCodeAt(i + 1)) || !isAsciiHex(text.charCodeAt(i + 2))) {
        return false;
      }
      i += 2;
      continue;
    }
    if (isUnreservedOrSubDelim(code)) continue;
    if (allowedExtra.length > 0 && allowedExtra.includes(text[i])) continue;
    return false;
  }
  return true;
}

function isValidIpv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => URI_IPV4_OCTET_RE.test(part));
}

function isValidIpv6(literal: string): boolean {
  const halves = literal.split('::');
  if (halves.length > 2) return false;
  const compressed = halves.length === 2;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = compressed && halves[1] ? halves[1].split(':') : [];
  const trailing = compressed ? right : left;
  let groups = 0;
  if (trailing.length > 0 && trailing[trailing.length - 1].includes('.')) {
    const ipv4 = trailing.pop()!;
    if (!isValidIpv4(ipv4)) return false;
    groups += 2;
  }
  for (const part of left) {
    if (!URI_IPV6_GROUP_RE.test(part)) return false;
    groups += 1;
  }
  for (const part of right) {
    if (!URI_IPV6_GROUP_RE.test(part)) return false;
    groups += 1;
  }
  return compressed ? groups < 8 : groups === 8;
}

function isValidAuthority(authority: string): boolean {
  const atIdx = authority.indexOf('@');
  let hostPort = authority;
  if (atIdx !== -1) {
    const userinfo = authority.slice(0, atIdx);
    if (!isValidUriComponent(userinfo, ':')) return false;
    hostPort = authority.slice(atIdx + 1);
  }
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    if (closeIdx === -1) return false;
    const literal = hostPort.slice(1, closeIdx);
    if (!URI_IPV_FUTURE_RE.test(literal) && !isValidIpv6(literal)) return false;
    const rest = hostPort.slice(closeIdx + 1);
    return rest === '' || (rest.startsWith(':') && URI_PORT_RE.test(rest.slice(1)));
  }
  if (hostPort.includes('[') || hostPort.includes(']')) return false;
  const colonIdx = hostPort.lastIndexOf(':');
  let host = hostPort;
  if (colonIdx !== -1) {
    if (!URI_PORT_RE.test(hostPort.slice(colonIdx + 1))) return false;
    host = hostPort.slice(0, colonIdx);
  }
  return !host.includes(':') && isValidUriComponent(host, '');
}

/** Clean-room RFC 3986 URI validator (`scheme ":" hier-part [ "?" query ] [ "#" fragment ]`) in linear time. */
export function isRfc3986Uri(value: string): boolean {
  const colonIdx = value.indexOf(':');
  if (colonIdx <= 0 || colonIdx + 1 >= value.length) return false;
  if (!URI_SCHEME_RE.test(value.slice(0, colonIdx))) return false;

  const afterScheme = value.slice(colonIdx + 1);
  const hashIdx = afterScheme.indexOf('#');
  const beforeHash = hashIdx === -1 ? afterScheme : afterScheme.slice(0, hashIdx);
  if (hashIdx !== -1 && !isValidUriComponent(afterScheme.slice(hashIdx + 1), ':@/?')) {
    return false;
  }

  const queryIdx = beforeHash.indexOf('?');
  const hierPart = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  if (hierPart.length === 0) return false;
  if (queryIdx !== -1 && !isValidUriComponent(beforeHash.slice(queryIdx + 1), ':@/?')) {
    return false;
  }

  if (hierPart.startsWith('//')) {
    const rest = hierPart.slice(2);
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const path = slashIdx === -1 ? '' : rest.slice(slashIdx);
    return isValidAuthority(authority) && isValidUriComponent(path, ':@/');
  }
  return isValidUriComponent(hierPart, ':@/');
}

export const ajv = new Ajv2020({
  strict: true,
  allErrors: true,
  coerceTypes: false,
  removeAdditional: false,
});

ajv.addFormat('uri', isRfc3986Uri);

// Add custom keyword for tracking and rejecting planned options
ajv.addKeyword({
  keyword: 'x-easyconvert-status',
  validate: function validatePlannedStatus(schemaVal: unknown, data: unknown) {
    if (schemaVal === 'planned' && data !== undefined) {
      return false;
    }
    return true;
  },
  error: {
    message: () => 'option_not_supported',
  },
});

// Refuses an object that carries a key only server code may set, naming each such key.
const validateServerOnlyKeys: SchemaValidateFunction = (keys: readonly string[], data: Record<string, unknown>) => {
  const present = keys.filter((key) => Object.hasOwn(data, key));
  validateServerOnlyKeys.errors = present.map((key) => ({
    keyword: SERVER_ONLY_KEYWORD,
    message: SERVER_ONLY_REASON,
    params: { serverOnlyProperty: key },
  }));
  return present.length === 0;
};

ajv.addKeyword({
  keyword: SERVER_ONLY_KEYWORD,
  type: 'object',
  schemaType: 'array',
  errors: true,
  validate: validateServerOnlyKeys,
});

// Register SSOT schemas with Ajv
ajv.addSchema(ConversionOptionsSchema);
ajv.addSchema(PipelineTaskSchema);
ajv.addSchema(NamedTaskSchema);
ajv.addSchema(TaskReportSchema);
ajv.addSchema(GraphNodeReportSchema);
ajv.addSchema(JobGraphSchema);
ajv.addSchema(JobCreateRequestSchema);
ajv.addSchema(ProblemDetailsSchema);
ajv.addSchema(JobResourceSchema);
ajv.addSchema(IdempotencyKeyHeaderSchema);
ajv.addSchema(WebhookSecretRotateRequestSchema);
ajv.addSchema(WebhookSecretRotateResponseSchema);
ajv.addSchema(OcrLanguageEntrySchema);
ajv.addSchema(OcrLanguagesResponseSchema);

/** A key as one segment of a JSON pointer, escaped as RFC 6901 and Ajv's `instancePath` escape it. */
function pointerSegment(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * JSON pointers of the keys in `document` that a property copy would turn into a prototype: an own `__proto__` key,
 * and an own `constructor` that holds an object with an own `prototype`. JSON.parse keeps such a key as plain data,
 * so no schema keyword sees it; `target[key] = value` in a later copy then sets the prototype, and every key under it
 * is inherited unchecked. The rule and the breadth-first walk (no recursion, so no nesting depth overflows the stack)
 * follow secure-json-parse `filter` (index.js 59-98, BSD-3-Clause) with both actions set to `error`. Unlike there, a
 * `constructor` that is `null` is data, not a TypeError. The walk visits each value of the parsed body once.
 */
function prototypeKeyPointers(document: unknown): string[] {
  const found: string[] = [];
  let level: Array<{ node: unknown; pointer: string }> = [{ node: document, pointer: '' }];
  while (level.length > 0) {
    const next: typeof level = [];
    for (const { node, pointer } of level) {
      if (typeof node !== 'object' || node === null) continue;
      const record = node as Record<string, unknown>;
      if (Object.hasOwn(record, '__proto__')) found.push(`${pointer}/__proto__`);
      const ctor = Object.hasOwn(record, 'constructor') ? record.constructor : undefined;
      if (typeof ctor === 'object' && ctor !== null && Object.hasOwn(ctor, 'prototype')) found.push(`${pointer}/constructor`);
      for (const key of Object.keys(record)) next.push({ node: record[key], pointer: `${pointer}/${pointerSegment(key)}` });
    }
    level = next;
  }
  return found;
}

/** A JSON pointer as the dotted name `invalidParams` uses. */
function paramName(pointer: string): string {
  return pointer.replace(/^\//, '').replace(/\//g, '.');
}

/**
 * Drops, for each `oneOf` that failed, the "wrong type" errors of its branches and its summary "must match exactly one schema"
 * error when some branch took the value by type and failed on its content (an error at the value or below it that is not a type
 * error of a branch), so only the errors of the branch that fits the value remain. A value no branch takes by type keeps every
 * error.
 */
function withoutUnionNoise(errors: readonly ErrorObject[]): ErrorObject[] {
  const noise = new Set<ErrorObject>();
  for (const union of errors.filter((e) => e.keyword === 'oneOf')) {
    const typeMisses = errors.filter((e) => e.keyword === 'type' && e.instancePath === union.instancePath && /\/oneOf\/\d+\/type$/.test(e.schemaPath));
    const contentErrors = errors.filter(
      (e) => e !== union && !typeMisses.includes(e) && (e.instancePath === union.instancePath || e.instancePath.startsWith(`${union.instancePath}/`))
    );
    if (typeMisses.length === 0 || contentErrors.length === 0) continue;
    noise.add(union);
    for (const miss of typeMisses) noise.add(miss);
  }
  return errors.filter((e) => !noise.has(e));
}

/**
 * Drops duplicate `additionalProperties` errors for keys already refused by `x-easyconvert-server-only`
 * at the same instance path so `invalidParams` reports the specific `server_only_option` reason once.
 */
function withoutDuplicateServerOnlyErrors(errors: readonly ErrorObject[]): ErrorObject[] {
  const serverOnlyKeys = new Set<string>();
  for (const err of errors) {
    if (err.keyword === SERVER_ONLY_KEYWORD) {
      const prop = (err.params as { serverOnlyProperty?: string }).serverOnlyProperty;
      if (prop) serverOnlyKeys.add(`${err.instancePath}\0${prop}`);
    }
  }
  if (serverOnlyKeys.size === 0) return [...errors];
  return errors.filter((err) => {
    if (err.keyword !== 'additionalProperties') return true;
    const prop = (err.params as { additionalProperty?: string }).additionalProperty;
    return !prop || !serverOnlyKeys.has(`${err.instancePath}\0${prop}`);
  });
}

export type ValidateResult<T> =
  | { ok: true; data: T; problem?: never; response?: never }
  | { ok: false; data?: never; problem: ProblemDetails; response: NextResponse };

/**
 * Validates arbitrary payload data against a JSON Schema contract.
 * Returns { ok: true, data } on success, or { ok: false, problem, response } with HTTP 422
 * and an RFC 9457 compliant ProblemDetails structure on failure.
 */
export function validateOrProblem<T = unknown>(
  schema: string | AnySchema,
  data: unknown,
  instanceUri: string = '/api/v1/jobs'
): ValidateResult<T> {
  let validator;
  if (typeof schema === 'string') {
    validator = ajv.getSchema(schema);
  } else if (typeof schema === 'object' && schema !== null && '$id' in schema && typeof schema.$id === 'string') {
    validator = ajv.getSchema(schema.$id) ?? ajv.compile(schema);
  } else {
    validator = ajv.compile(schema);
  }

  if (!validator) {
    const detail = 'Internal validation schema configuration error.';
    const problem: ProblemDetails = {
      type: `${PROBLEM_TYPE_BASE}internal-server-error`,
      title: 'Internal Server Error',
      status: 500,
      detail,
      instance: instanceUri,
      success: false,
      error: detail,
    };
    return {
      ok: false,
      problem,
      response: createProblemDetailsResponse(500, detail, instanceUri),
    };
  }

  const prototypeKeys = prototypeKeyPointers(data);
  if (prototypeKeys.length > 0) {
    return validationProblem(
      prototypeKeys.map((pointer) => ({ name: paramName(pointer), reason: PROTOTYPE_KEY_REASON })),
      false,
      instanceUri
    );
  }

  const isValid = validator(data);
  if (isValid) {
    return { ok: true, data: data as T };
  }

  const errors = withoutDuplicateServerOnlyErrors(withoutUnionNoise(validator.errors || []));
  let isPlannedOption = false;

  const invalidParams: Array<{ name: string; reason: string }> = errors.map((err) => {
    const keyParams = err.params as {
      code?: string;
      missingProperty?: string;
      additionalProperty?: string;
      serverOnlyProperty?: string;
    };
    const isPlanned =
      err.keyword === 'x-easyconvert-status' ||
      err.message === 'option_not_supported' ||
      keyParams?.code === 'option_not_supported';
    if (isPlanned) {
      isPlannedOption = true;
    }

    let fieldPath = paramName(err.instancePath);
    const missingProp = keyParams?.missingProperty;
    const additionalProp = keyParams?.additionalProperty ?? keyParams?.serverOnlyProperty;

    if (missingProp) {
      fieldPath = fieldPath ? `${fieldPath}.${missingProp}` : missingProp;
    } else if (additionalProp) {
      fieldPath = fieldPath ? `${fieldPath}.${additionalProp}` : additionalProp;
    } else if (!fieldPath) {
      fieldPath = 'payload';
    }

    const reason = isPlanned ? 'option_not_supported' : err.message || 'validation failed';
    return { name: fieldPath, reason };
  });

  return validationProblem(invalidParams, isPlannedOption, instanceUri);
}

/** The 422 that refuses a request, naming each offending field. */
function validationProblem(
  invalidParams: Array<{ name: string; reason: string }>,
  isPlannedOption: boolean,
  instanceUri: string
): { ok: false; problem: ProblemDetails; response: NextResponse } {
  const status = 422;
  const type = isPlannedOption
    ? `${PROBLEM_TYPE_BASE}option-not-supported`
    : `${PROBLEM_TYPE_BASE}unprocessable-entity`;
  const title = isPlannedOption ? 'Option Not Supported' : 'Unprocessable Entity';

  const detail = isPlannedOption
    ? `Requested option is planned but not currently supported: option_not_supported (${invalidParams.map((p) => p.name).join(', ')})`
    : `Request validation failed: ${invalidParams.map((p) => `${p.name} ${p.reason}`).join('; ')}`;

  const problem: ProblemDetails = {
    type,
    title,
    status,
    detail,
    instance: instanceUri,
    invalidParams,
    success: false,
    error: detail,
  };

  const response = createProblemDetailsResponse(
    status,
    detail,
    instanceUri,
    title,
    type,
    undefined,
    invalidParams
  );

  return {
    ok: false,
    problem,
    response,
  };
}
