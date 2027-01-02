import { describe, expect, it } from 'vitest';
import { GET as getOpenApiSpec } from '../src/app/api/openapi.json/route';
import { BACKEND_PDF_TOOLS, isWatermarkTool, WEB_TOOLS } from '../src/lib/tools/tool-names';

/** The OpenAPI document of the web tool routes (`/api/tools/<tool>`) against the tools the route runs. */

interface Operation {
  'x-internal'?: boolean;
  security: Array<Record<string, unknown>>;
  requestBody: { content: Record<string, { schema: { properties: Record<string, unknown>; required?: string[] } }> };
  responses: Record<
    string,
    {
      headers?: Record<string, { description?: string; schema?: Record<string, unknown> }>;
      content?: Record<string, { schema: { type?: string; format?: string; properties?: Record<string, unknown> } }>;
    }
  >;
}

async function operations(): Promise<Record<string, Operation>> {
  const spec = (await (await getOpenApiSpec()).json()) as { paths: Record<string, { post?: Operation }> };
  return Object.fromEntries(WEB_TOOLS.map((tool) => [tool, spec.paths[`/api/tools/${tool}`]?.post as Operation]));
}

describe('the web tool routes in the OpenAPI document', () => {
  it.each(WEB_TOOLS)('documents /api/tools/%s as an internal route that takes files and an anonymous caller', async (tool) => {
    const operation = (await operations())[tool];
    expect(operation, tool).toBeDefined();
    expect(operation['x-internal']).toBe(true);
    expect(operation.security).toContainEqual({});
    const form = operation.requestBody.content['multipart/form-data'].schema;
    const expectedProperties = isWatermarkTool(tool) ? ['files', 'options', 'watermarkImage'] : ['files', 'options'];
    expect(Object.keys(form.properties).sort()).toEqual(expectedProperties);
    expect(form.required).toEqual(['files']);
  });

  it.each(WEB_TOOLS)('lists the answers of /api/tools/%s that the route gives', async (tool) => {
    const operation = (await operations())[tool];
    expect(Object.keys(operation.responses).sort()).toEqual(['200', '400', '401', '411', '413', '415', '422', '429', '499', '500', '503', '504']);
  });

  it('answers a listing of the archive as JSON, not as a file', async () => {
    const content = (await operations())['archive-extract'].responses['200'].content ?? {};
    expect(Object.keys(content)).toEqual(['application/json']);
    expect(Object.keys(content['application/json'].schema.properties ?? {})).toEqual(['success', 'entries']);
  });

  it('answers an archive in the media type of each format it can write', async () => {
    const content = (await operations())['archive-create'].responses['200'].content ?? {};
    expect(Object.keys(content).sort()).toEqual([
      'application/gzip',
      'application/x-7z-compressed',
      'application/x-bzip2',
      'application/x-tar',
      'application/x-xz',
      'application/zip',
      'application/zstd',
    ]);
  });

  it.each(BACKEND_PDF_TOOLS)('documents backend PDF route /api/tools/%s with internal contract and headers', async (tool) => {
    const spec = (await (await getOpenApiSpec()).json()) as { paths: Record<string, { post?: Operation }> };
    const operation = spec.paths[`/api/tools/${tool}`]?.post;
    expect(operation, tool).toBeDefined();
    expect(operation?.['x-internal']).toBe(true);
    expect(operation?.security).toContainEqual({});
    expect(Object.keys(operation?.responses ?? {}).sort()).toEqual([
      '200', '400', '401', '411', '413', '415', '422', '429', '499', '500', '503', '504',
    ]);
    const headers = operation?.responses['200']?.headers;
    expect(headers?.['X-Processing-Time-Ms']?.schema, tool).toEqual({ type: 'integer', minimum: 0 });
    expect(headers?.['Idempotent-Replayed']?.schema, tool).toEqual({ type: 'string', enum: ['true'] });
  });

  it('names the offline quota store among the answers, as /api/convert does', async () => {
    const offline = await Promise.all(WEB_TOOLS.map(async (tool) => JSON.stringify((await operations())[tool].responses['503'])));
    expect(offline.filter((answer) => answer.includes('errors#service-unavailable') && answer.includes('Retry-After'))).toHaveLength(WEB_TOOLS.length);
  });

  it('names the files, the options and the answer of each tool', async () => {
    const json = JSON.stringify(await operations());
    for (const word of ['too_few_files', 'application/zip', 'application/pdf', 'application/json', 'everyNPages', 'rotation', 'tar.gz', 'unlimited when commercial pricing is suspended', '8192 characters', 'concurrency slot']) {
      expect(json, word).toContain(word);
    }
  });

  it('documents X-Processing-Time-Ms on every sync tool route and aligns Idempotent-Replayed headers without stale spelling', async () => {
    const spec = (await (await getOpenApiSpec()).json()) as {
      paths: Record<string, { post?: Operation }>;
    };
    const serialized = JSON.stringify(spec);
    expect(serialized).not.toContain('Idempotency-Replayed');

    for (const tool of WEB_TOOLS) {
      const headers = spec.paths[`/api/tools/${tool}`]?.post?.responses['200']?.headers;
      expect(headers?.['X-Processing-Time-Ms']?.schema, tool).toEqual({ type: 'integer', minimum: 0 });
      expect(headers?.['Idempotent-Replayed']?.schema, tool).toEqual({ type: 'string', enum: ['true'] });
    }
    expect(spec.paths['/api/tools/edit-metadata/inspect']?.post?.responses['200']?.headers?.['X-Processing-Time-Ms']?.schema).toEqual({
      type: 'integer',
      minimum: 0,
    });
    expect(spec.paths['/api/v1/convert']?.post?.responses['200']?.headers?.['Idempotent-Replayed']?.schema).toEqual({
      type: 'string',
      enum: ['true'],
    });
    expect(spec.paths['/api/v1/convert']?.post?.responses['200']?.headers?.['X-Conversion-Time-Ms']?.schema).toEqual({
      type: 'integer',
      minimum: 0,
    });
    expect(spec.paths['/api/v1/convert']?.post?.responses['202']?.headers?.['Idempotent-Replayed']?.schema).toEqual({
      type: 'string',
      enum: ['true'],
    });
    expect(spec.paths['/api/v1/jobs']?.post?.responses['202']?.headers?.['Idempotent-Replayed']?.schema).toEqual({
      type: 'string',
      enum: ['true'],
    });
  });
});
