import { describe, it, expect } from 'vitest';
import { Validator } from '@seriousme/openapi-schema-validator';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { buildOpenApiDocument, buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import { SERVER_ONLY_KEYWORD } from '../src/lib/api/contracts/server-only-options';
import { PIPELINE_OPERATIONS } from '../src/lib/api/contracts/enums';
import {
  PipelineTaskSchema,
  ConversionOptionsSchema,
  JobCreateRequestSchema,
  ProblemDetailsSchema,
  JobResourceSchema,
} from '../src/lib/api/contracts/schemas';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { isRfc3986Uri, validateOrProblem } from '../src/lib/api/contracts/validate';

describe('API Contract SSOT & Schema Drift Safeguards', () => {
  it('(a) validates OpenAPI 3.1 specification document using third-party OpenAPI schema validator', async () => {
    const res = await getOpenApiSpec();
    expect(res.status).toBe(200);

    const openApiSpec = await res.json();
    expect(openApiSpec.openapi).toBe('3.1.0');
    expect(openApiSpec.info.title).toContain('FileFairy');

    const validator = new Validator();
    const validationResult = await validator.validate(openApiSpec);

    expect(validationResult.valid).toBe(true);
    expect(validationResult.errors).toBeUndefined();
  });

  it('strips internal Ajv validation keywords from full and public OpenAPI documents', () => {
    expect(SERVER_ONLY_KEYWORD).toBe('x-filefairy-server-only');
    expect(Object.hasOwn(ConversionOptionsSchema, SERVER_ONLY_KEYWORD)).toBe(true);

    const collectInternalKeys = (node: unknown, path = ''): string[] => {
      if (Array.isArray(node)) return node.flatMap((child, i) => collectInternalKeys(child, `${path}[${i}]`));
      if (node === null || typeof node !== 'object') return [];
      const found: string[] = [];
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = path ? `${path}.${key}` : key;
        if (key.startsWith('x-easyconvert-') || key.startsWith('x-filefairy-')) found.push(nextPath);
        found.push(...collectInternalKeys(value, nextPath));
      }
      return found;
    };

    for (const doc of [buildOpenApiDocument(), buildPublicOpenApiDocument()]) {
      expect(doc.openapi).toBe('3.1.0');
      expect(collectInternalKeys(doc)).toEqual([]);
      const serialized = JSON.stringify(doc);
      expect(serialized).not.toContain('x-easyconvert-');
      expect(serialized).not.toContain('x-filefairy-');
    }
  });

  it('(b) guarantees PipelineTaskSchema operation enum strictly mirrors PIPELINE_OPERATIONS SSOT', () => {
    const schemaOperationEnum = Array.from(PipelineTaskSchema.properties.operation.enum);
    const expectedOperations = [
      'convert',
      'ocr',
      'optimize',
      'thumbnail',
      'media.thumbnail',
      'archive',
      'archive/create',
      'archive.create',
      'metadata',
      'export/url',
    ];

    expect(schemaOperationEnum).toEqual(expectedOperations);
    expect(schemaOperationEnum).toEqual(Array.from(PIPELINE_OPERATIONS));
  });

  it('(c) verifies every format optionsSchema key across the registry exists in ConversionOptionsSchema', () => {
    const registryOptionKeys = new Set<string>();

    for (const format of Object.values(FORMAT_REGISTRY)) {
      if (format.optionsSchema) {
        for (const key of Object.keys(format.optionsSchema)) {
          registryOptionKeys.add(key);
        }
      }
    }

    expect(registryOptionKeys.size).toBeGreaterThan(15);
    const schemaPropertyKeys = Object.keys(ConversionOptionsSchema.properties);

    for (const registryKey of registryOptionKeys) {
      expect(schemaPropertyKeys).toContain(registryKey);
      const propDefinition = (ConversionOptionsSchema.properties as Record<string, any>)[registryKey];
      expect(propDefinition).toBeDefined();
      expect(typeof propDefinition).toBe('object');
    }
  });

  it('carries no planned marker on the media options that are now implemented', () => {
    const properties = ConversionOptionsSchema.properties as Record<string, any>;

    // aspectRatio, fastStart and duration were planned; the engines read them now, with ranges.
    for (const key of ['aspectRatio', 'fastStart', 'duration']) {
      expect(properties[key]).toBeDefined();
      expect(properties[key]['x-filefairy-status']).toBeUndefined();
    }
    expect(properties.duration.exclusiveMinimum).toBe(0);
    expect(properties.fastStart.type).toBe('boolean');
    expect(properties.aspectRatio.oneOf).toHaveLength(2);

    // WP-40 promoted 'pages' to a fully active, supported conversion option
    expect(properties.pages).toBeDefined();
    expect(properties.pages['x-filefairy-status']).toBeUndefined();

    // WP-43 promoted 'sheetIndex' and added 'sheetMode' as fully active, supported conversion options
    expect(properties.sheetIndex).toBeDefined();
    expect(properties.sheetIndex['x-filefairy-status']).toBeUndefined();
    expect(properties.sheetMode).toBeDefined();
    expect(properties.sheetMode['x-filefairy-status']).toBeUndefined();

    // WP-44a added 'video' and 'trim' as fully active, supported conversion options
    expect(properties.video).toBeDefined();
    expect(properties.video.type).toBe('object');
    expect(properties.video['x-filefairy-status']).toBeUndefined();
    expect(properties.trim).toBeDefined();
    expect(properties.trim.type).toBe('object');
    expect(properties.trim['x-filefairy-status']).toBeUndefined();

    // WP-44b added 'audio', 'subtitles', and 'thumbnail' as fully active, supported conversion options
    expect(properties.audio).toBeDefined();
    expect(properties.audio.type).toBe('object');
    expect(properties.audio['x-filefairy-status']).toBeUndefined();
    expect(properties.subtitles).toBeDefined();
    expect(properties.subtitles.type).toBe('object');
    expect(properties.subtitles['x-filefairy-status']).toBeUndefined();
    expect(properties.thumbnail).toBeDefined();
    expect(properties.thumbnail.type).toBe('object');
    expect(properties.thumbnail['x-filefairy-status']).toBeUndefined();

    // WP-44c added 'packaging' as a fully active, supported conversion option
    expect(properties.packaging).toBeDefined();
    expect(properties.packaging.type).toBe('object');
    expect(properties.packaging['x-filefairy-status']).toBeUndefined();
  });

  it('still rejects an option a schema marks planned with 422 option_not_supported', () => {
    // No shipped option is planned now, so the keyword is exercised on a schema of its own.
    const schema = { type: 'object', properties: { later: { type: 'string', 'x-filefairy-status': 'planned' }, now: { type: 'string' } } };
    expect(validateOrProblem(schema, { now: 'x' }).ok).toBe(true);
    const rejected = validateOrProblem(schema, { later: 'x' });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error('schema accepted a planned option');
    expect(rejected.problem.status).toBe(422);
    expect(rejected.problem.type).toBe('https://convert.aquilaxk.site/api-docs/errors#option-not-supported');
    expect(rejected.problem.invalidParams?.map((p) => p.name)).toEqual(['later']);
  });

  it('enforces canonical $id URIs across all contract schemas', () => {
    expect(ConversionOptionsSchema.$id).toBe('https://easyconvert.local/schemas/conversion-options.json');
    expect(PipelineTaskSchema.$id).toBe('https://easyconvert.local/schemas/pipeline-task.json');
    expect(JobCreateRequestSchema.$id).toBe('https://easyconvert.local/schemas/job-create-request.json');
    expect(ProblemDetailsSchema.$id).toBe('https://easyconvert.local/schemas/problem-details.json');
    expect(JobResourceSchema.$id).toBe('https://easyconvert.local/schemas/job-resource.json');
  });

  it('guarantees /api/v1/jobs OpenAPI JSON request body is derived from JobCreateRequest contract', async () => {
    const res = await getOpenApiSpec();
    const openApiSpec = await res.json();
    const jobsPost = openApiSpec.paths['/api/v1/jobs'].post;
    const jsonReqSchema = jobsPost.requestBody.content['application/json'].schema;

    const localizedRefMap: Record<string, string> = {
      'https://easyconvert.local/schemas/conversion-options.json': '#/components/schemas/ConversionOptions',
      'https://easyconvert.local/schemas/pipeline-task.json': '#/components/schemas/PipelineTask',
      'https://easyconvert.local/schemas/named-task.json': '#/components/schemas/NamedTask',
      'https://easyconvert.local/schemas/job-graph.json': '#/components/schemas/JobGraph',
    };
    const localizeContractSchema = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(localizeContractSchema);
      if (node === null || typeof node !== 'object') return node;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === '$id') continue;
        out[key] =
          key === '$ref' && typeof value === 'string' && value in localizedRefMap
            ? localizedRefMap[value]
            : localizeContractSchema(value);
      }
      return out;
    };

    const expectedJobCreateRequest = localizeContractSchema(JobCreateRequestSchema) as {
      properties: { tasks: unknown };
    };
    expect(jsonReqSchema.properties.tasks).toEqual(expectedJobCreateRequest.properties.tasks);
    expect(openApiSpec.components.schemas.JobCreateRequest).toEqual(expectedJobCreateRequest);
    expect(openApiSpec.components.schemas.JobCreateRequest.$id).toBeUndefined();

    // Per-node control endpoints and DAG control schema fields are registered in both full and public OpenAPI docs
    const publicDoc = buildPublicOpenApiDocument() as unknown as {
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> };
    };
    expect(publicDoc.paths['/api/v1/jobs/{id}/nodes/{nodeId}/cancel']?.post).toBeDefined();
    expect(publicDoc.paths['/api/v1/jobs/{id}/nodes/{nodeId}/retry']?.post).toBeDefined();
    expect(publicDoc.components.schemas.NamedTask.properties?.ignore_error).toBeDefined();
    expect(publicDoc.components.schemas.TaskReport.properties?.waiting_reason).toBeDefined();
    expect(publicDoc.components.schemas.TaskReport.properties?.waiting_on).toBeDefined();
    expect(publicDoc.components.schemas.GraphNodeReport.properties?.waiting_reason).toBeDefined();
    expect(publicDoc.components.schemas.GraphNodeReport.properties?.waiting_on).toBeDefined();
  });

  it('validates RFC 3986 uri formats strictly and in linear time', () => {
    const valid = [
      'https://convert.aquilaxk.site/api-docs/errors#unprocessable-entity',
      'http://example.com:8080/path/to/file%20name?a=1&b=2#frag',
      'https://[::1]:443/v1/jobs',
      'https://[2001:db8::192.0.2.33]/resource',
      'https://[v1.fe80::a+en1]/resource',
      'https://user:pass@example.com/hook',
      'urn:isbn:0451450523',
      'mailto:ops@example.com',
      'foo+bar-1.2://host/path',
    ];
    for (const uri of valid) {
      expect(isRfc3986Uri(uri), uri).toBe(true);
    }

    const invalid = [
      '',
      'http:',
      'foo:?bar',
      'foo:#bar',
      '/relative/path',
      'example.com/no-scheme',
      '1abc://example.com',
      'https://exa mple.com/path',
      'https://example.com/%ZZ',
      'https://example.com/%2',
      'https://example.com/a#b#c',
      'https://[invalid]/',
      'https://[2001:db8::1::2]/',
      'https://example.com:abc/',
      'https://example.com/[bad]',
      'https://example.com/\r\nInjected: 1',
    ];
    for (const uri of invalid) {
      expect(isRfc3986Uri(uri), uri).toBe(false);
    }

    // Linear-time ReDoS check on a 50 KB crafted input.
    const URI_REDOS_HANG_GUARD_MS = 10_000;
    const hugeInvalid = `https://${'a'.repeat(50_000)}/path?q=${'b'.repeat(1000)} %ZZ`;
    const started = performance.now();
    expect(isRfc3986Uri(hugeInvalid)).toBe(false);
    expect(performance.now() - started).toBeLessThan(URI_REDOS_HANG_GUARD_MS);
  });
});
