import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as formatsGet } from '../src/app/api/formats/route';
import { GET as operationsGet } from '../src/app/api/v1/operations/route';
import { GET as healthGet } from '../src/app/api/health/route';
import { validateApiAccess } from '../src/lib/api-keys/guard';
import { buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import { REGION_HEADER, REGION_MISMATCH_CODE, REGION_MISMATCH_PROBLEM_TYPE } from '../src/lib/api/region';
import { V1_CORS_ALLOW_HEADERS, V1_CORS_EXPOSE_HEADERS } from '../src/lib/api/v1-cors';
import { GRAPH_OPERATIONS } from '../src/lib/jobs/graph-operations';
import { publishLiveWorkerEngines, resetLocalLiveWorkersForTests } from '../src/lib/queue/worker-presence';
import { middleware } from '../src/middleware';
import { CATEGORIES, CATEGORY_ORDER, getFormatsByCategory } from '../src/lib/registry';

const BASE_URL = 'http://localhost:3000';

async function get(query = ''): Promise<Response> {
  return formatsGet(new NextRequest(`${BASE_URL}/api/formats${query}`));
}

describe('GET /api/formats query filters', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('filters the format catalogue by category, returning only the image formats for category=image', async () => {
    const res = await get('?category=image');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    const body = await res.json();
    expect(body.count).toBe(60);
    expect(body.formats).toHaveLength(60);
    expect(body.formats.every((format: { category: string }) => format.category === 'image')).toBe(true);
    expect(body.formats.map((format: { id: string }) => format.id)).toEqual(getFormatsByCategory('image').map((format) => format.id));
    expect(body.categories).toEqual(CATEGORIES);
    expect(body.categories.find((category: { id: string }) => category.id === 'image').count).toBe(60);
    expect(body).not.toHaveProperty('pairs');
  });

  it.each(CATEGORY_ORDER)('matches the registry count for category=%s', async (categoryId) => {
    const expected = CATEGORIES.find((category) => category.id === categoryId)!;
    const res = await get(`?category=${categoryId}`);
    expect(res.status, categoryId).toBe(200);
    const body = await res.json();
    expect(body.count, categoryId).toBe(expected.count);
    expect(body.formats, categoryId).toHaveLength(expected.count);
    expect(
      body.formats.every((format: { category: string }) => format.category === categoryId),
      categoryId
    ).toBe(true);
  });

  it('refuses an unknown category with the known category ids', async () => {
    const res = await get('?category=not-a-category');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.detail).toContain('Unknown category');
    expect(body.categories).toEqual([...CATEGORY_ORDER]);
  });

  it('filters pairs by source, target and engine and combines them with category', async () => {
    const onePair = await (await get('?source=pdf&target=jpg')).json();
    expect(onePair.pairs).toHaveLength(1);
    expect(onePair.pairs[0]).toMatchObject({ source: 'pdf', target: 'jpg' });
    expect(onePair.pairs[0].engines.length).toBeGreaterThan(0);

    const bySource = await (await get('?source=pdf')).json();
    expect(bySource.pairs.length).toBeGreaterThan(10);
    expect(bySource.pairs.every((pair: { source: string }) => pair.source === 'pdf')).toBe(true);

    const byTarget = await (await get('?target=jpg')).json();
    expect(byTarget.pairs.length).toBeGreaterThan(10);
    expect(byTarget.pairs.every((pair: { target: string }) => pair.target === 'jpg')).toBe(true);

    const byEngine = await (await get('?engine=poppler')).json();
    expect(byEngine.pairs.length).toBeGreaterThan(0);
    expect(
      byEngine.pairs.every((pair: { engines: Array<{ id: string }> }) => pair.engines.some((engine) => engine.id === 'poppler'))
    ).toBe(true);

    const combined = await (await get('?category=image&source=png&target=jpg')).json();
    expect(combined.count).toBe(60);
    expect(combined.formats).toHaveLength(60);
    expect(combined.pairs).toHaveLength(1);
    expect(combined.pairs[0]).toMatchObject({ source: 'png', target: 'jpg' });

    expect((await get('?source=not-a-format')).status).toBe(400);
    expect((await get('?target=not-a-format')).status).toBe(400);
    expect((await get('?engine=not-an-engine')).status).toBe(400);
  });

  it('documents category alongside source, target and engine in the public OpenAPI document', () => {
    const spec = buildPublicOpenApiDocument() as unknown as {
      paths: Record<string, { get: { parameters: Array<{ name: string; in: string; schema?: { enum?: string[] } }> } }>;
    };
    const parameters = spec.paths['/api/formats'].get.parameters;
    expect(parameters.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['category', 'source', 'target', 'engine'])
    );
    const category = parameters.find((parameter) => parameter.name === 'category')!;
    expect(category.in).toBe('query');
    expect(category.schema?.enum).toEqual([...CATEGORY_ORDER]);
  });
});

describe('GET /api/v1/operations catalog and X-FileFairy-Region routing', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function getOps(query = '', headers?: Record<string, string>): Promise<Response> {
    return operationsGet(new NextRequest(`${BASE_URL}/api/v1/operations${query}`, { headers }));
  }

  it('returns all 40 GRAPH_OPERATIONS with categories, billing metadata, and honest capture availability', async () => {
    const res = await getOps();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.count).toBe(GRAPH_OPERATIONS.length);
    expect(body.operations).toHaveLength(40);
    expect(body.region).toBeNull();
    expect(body.operations.map((op: { id: string }) => op.id)).toEqual([...GRAPH_OPERATIONS]);

    const capture = body.operations.find((op: { id: string }) => op.id === 'capture.website');
    expect(capture).toMatchObject({
      id: 'capture.website',
      operation: 'capture/website',
      category: 'process',
      available: true,
      billing: { rule: 'free', baseWeight: 0, surchargeEligible: false },
    });

    // When PRICING_ENABLED=true, nominal credit rules are exposed.
    vi.stubEnv('PRICING_ENABLED', 'true');
    const pricedCapture = (await (await getOps('?operation=capture/website')).json()).operations[0];
    expect(pricedCapture).toMatchObject({
      id: 'capture.website',
      billing: { rule: 'once', baseWeight: 2, surchargeEligible: true },
    });
    vi.stubEnv('PRICING_ENABLED', '');

    const importS3 = body.operations.find((op: { id: string }) => op.id === 'import.s3');
    expect(importS3).toMatchObject({
      operation: 'import/s3',
      category: 'import',
      billing: { rule: 'free', baseWeight: 0, surchargeEligible: false },
    });

    const exportUrl = body.operations.find((op: { id: string }) => op.id === 'export.url');
    expect(exportUrl).toMatchObject({
      operation: 'export/url',
      category: 'export',
      billing: { rule: 'free', baseWeight: 0, surchargeEligible: false },
    });

    // Respects CAPTURE_WEBSITE_ENABLED=false honestly
    vi.stubEnv('CAPTURE_WEBSITE_ENABLED', 'false');
    const disabledBody = await (await getOps('?operation=capture/website')).json();
    expect(disabledBody.count).toBe(1);
    expect(disabledBody.operations[0]).toMatchObject({
      id: 'capture.website',
      operation: 'capture/website',
      available: false,
    });
  });

  it('supports operation, input_format, output_format, engine, and include=options_schema,engine_versions filters', async () => {
    const byCanonical = await (await getOps('?operation=archive.create')).json();
    expect(byCanonical.operations.map((op: { id: string }) => op.id)).toEqual(['archive.create']);

    const byPublicSlash = await (await getOps('?operation=archive/create')).json();
    expect(byPublicSlash.operations.map((op: { id: string }) => op.id)).toEqual(['archive.create']);

    const filtered = await (
      await getOps('?input_format=pdf&output_format=jpg&engine=poppler&include=options_schema,engine_versions')
    ).json();
    expect(filtered.engines.length).toBeGreaterThan(0);
    expect(filtered.pairs).toHaveLength(1);
    expect(filtered.pairs[0]).toMatchObject({ source: 'pdf', target: 'jpg' });
    expect(filtered.operations.some((op: { id: string }) => op.id === 'convert')).toBe(true);
    const convertOp = filtered.operations.find((op: { id: string }) => op.id === 'convert');
    expect(convertOp.optionsSchema).toBeDefined();
    expect(convertOp.engines).toHaveLength(1);
    expect(convertOp.engines[0].id).toBe('poppler');
    expect(Array.isArray(convertOp.engines[0].versions)).toBe(true);

    // Invalid query parameters return 400 Problem Details
    expect((await getOps('?operation=unknown_op')).status).toBe(400);
    expect((await getOps('?input_format=not_a_format')).status).toBe(400);
    expect((await getOps('?output_format=not_a_format')).status).toBe(400);
    expect((await getOps('?engine=not_an_engine')).status).toBe(400);
    expect((await getOps('?include=bogus_flag')).status).toBe(400);
  });

  it('documents /api/v1/operations and granular scopes in the public OpenAPI document', () => {
    const spec = buildPublicOpenApiDocument() as unknown as {
      paths: Record<string, Record<string, { parameters?: Array<{ name: string }>; security?: Array<Record<string, string[]>> }>>;
    };
    const opsGet = spec.paths['/api/v1/operations']?.get;
    expect(opsGet).toBeDefined();
    expect(opsGet?.parameters?.map((p) => p.name)).toEqual(
      expect.arrayContaining(['operation', 'input_format', 'output_format', 'engine', 'include', REGION_HEADER])
    );
    expect(spec.paths['/api/v1/storage/credentials']?.post?.security?.[0]?.ApiKeyAuth).toEqual(['credentials:write']);
    expect(spec.paths['/api/v1/webhooks']?.post?.security?.[0]?.ApiKeyAuth).toEqual(['webhooks:write']);
    expect(spec.paths['/api/v1/presets']?.get?.security?.[0]?.ApiKeyAuth).toEqual(['presets:read']);
    expect(spec.paths['/api/v1/signed-urls']?.post?.security?.[0]?.ApiKeyAuth).toEqual(['signed_urls:write']);
    expect(spec.paths['/api/v1/watched-sources']?.post?.security?.[0]?.ApiKeyAuth).toEqual(['watched_sources:write']);
  });

  it('attaches X-FileFairy-Region when DEPLOYMENT_REGION is configured and fails closed 422 on region mismatch', async () => {
    vi.stubEnv('DEPLOYMENT_REGION', 'eu-frankfurt-1');

    // /api/v1/operations exposes header + body region and accepts matching header (case-insensitive)
    const okOps = await getOps('', { [REGION_HEADER]: 'EU-FRANKFURT-1' });
    expect(okOps.status).toBe(200);
    expect(okOps.headers.get(REGION_HEADER)).toBe('eu-frankfurt-1');
    expect((await okOps.json()).region).toBe('eu-frankfurt-1');

    // Mismatched region header fails closed with 422 Problem Details
    const badOps = await getOps('', { [REGION_HEADER]: 'us-east-1' });
    expect(badOps.status).toBe(422);
    expect(badOps.headers.get('content-type')).toBe('application/problem+json');
    expect(badOps.headers.get(REGION_HEADER)).toBe('eu-frankfurt-1');
    const badOpsBody = await badOps.json();
    expect(badOpsBody).toMatchObject({
      status: 422,
      type: REGION_MISMATCH_PROBLEM_TYPE,
      code: REGION_MISMATCH_CODE,
      availableRegions: ['eu-frankfurt-1'],
    });

    // /api/health exposes X-FileFairy-Region header and region field
    const healthRes = await healthGet(new NextRequest(`${BASE_URL}/api/health`));
    expect(healthRes.headers.get(REGION_HEADER)).toBe('eu-frankfurt-1');
    const healthBody = await healthRes.json();
    expect(healthBody.region).toBe('eu-frankfurt-1');

    // validateApiAccess fails closed with 422 on mismatched X-FileFairy-Region
    const authMismatch = await validateApiAccess(
      new NextRequest(`${BASE_URL}/api/v1/presets`, { headers: { [REGION_HEADER]: 'ap-seoul-1' } }),
      { requiredUnits: 0 }
    );
    expect(authMismatch.authorized).toBe(false);
    expect(authMismatch.status).toBe(422);
    expect(authMismatch.code).toBe(REGION_MISMATCH_CODE);
    expect(authMismatch.problemType).toBe(REGION_MISMATCH_PROBLEM_TYPE);
    expect(authMismatch.problemExtensions).toEqual({
      code: REGION_MISMATCH_CODE,
      availableRegions: ['eu-frankfurt-1'],
    });

    // Edge middleware enforces region mismatch on /api/v1/* and attaches X-FileFairy-Region
    const mwMismatch = await middleware(
      new NextRequest(`${BASE_URL}/api/v1/operations`, { headers: { [REGION_HEADER]: 'us-west-2' } })
    );
    expect(mwMismatch.status).toBe(422);
    expect(mwMismatch.headers.get(REGION_HEADER)).toBe('eu-frankfurt-1');
    const mwBody = await mwMismatch.json();
    expect(mwBody.code).toBe(REGION_MISMATCH_CODE);
    expect(mwBody.availableRegions).toEqual(['eu-frankfurt-1']);

    // Unconfigured DEPLOYMENT_REGION also fails closed when caller explicitly requests a region
    vi.stubEnv('DEPLOYMENT_REGION', '');
    const unconfiguredMismatch = await getOps('', { [REGION_HEADER]: 'us-east-1' });
    expect(unconfiguredMismatch.status).toBe(422);
    expect((await unconfiguredMismatch.json()).availableRegions).toEqual([]);

    // CORS headers allow and expose X-FileFairy-Region (and expose Warning)
    expect(V1_CORS_ALLOW_HEADERS).toContain(REGION_HEADER);
    expect(V1_CORS_EXPOSE_HEADERS).toContain(REGION_HEADER);
    expect(V1_CORS_EXPOSE_HEADERS).toContain('Warning');
  });

  it('reports live worker engine availability in WEB_EXECUTION_MODE=queue-only for GET /api/v1/operations', async () => {
    vi.stubEnv('WEB_EXECUTION_MODE', 'queue-only');
    resetLocalLiveWorkersForTests();
    try {
      const now = Date.now();
      await publishLiveWorkerEngines(
        [
          { id: 'easyconvert', installed: true, version: '0.1.0' },
          { id: 'ffmpeg', installed: false },
          { id: 'libreoffice', installed: true, version: '26.8.3.1' },
        ],
        'worker-ops-test:1',
        now
      );

      const res = await getOps('?include=engine_versions');
      expect(res.status).toBe(200);
      const body = await res.json();
      const mediaPackage = body.operations.find((op: { id: string }) => op.id === 'media.package');
      expect(mediaPackage.available).toBe(false);
      expect(mediaPackage.engines[0]).toMatchObject({ id: 'ffmpeg', available: false, versions: [] });

      const convert = body.operations.find((op: { id: string }) => op.id === 'convert');
      const lo = convert.engines.find((e: { id: string }) => e.id === 'libreoffice');
      expect(lo).toMatchObject({ id: 'libreoffice', available: true, version: '26.8.3.1' });
    } finally {
      resetLocalLiveWorkersForTests();
    }
  });
});
