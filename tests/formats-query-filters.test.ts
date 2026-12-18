import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as formatsGet } from '../src/app/api/formats/route';
import { buildPublicOpenApiDocument } from '../src/lib/api/openapi';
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
    expect(body.count).toBe(55);
    expect(body.formats).toHaveLength(55);
    expect(body.formats.every((format: { category: string }) => format.category === 'image')).toBe(true);
    expect(body.formats.map((format: { id: string }) => format.id)).toEqual(getFormatsByCategory('image').map((format) => format.id));
    expect(body.categories).toEqual(CATEGORIES);
    expect(body.categories.find((category: { id: string }) => category.id === 'image').count).toBe(55);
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
    expect(combined.count).toBe(55);
    expect(combined.formats).toHaveLength(55);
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
