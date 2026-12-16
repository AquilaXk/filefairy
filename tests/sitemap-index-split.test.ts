import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as sitemapIndexGet } from '../src/app/sitemap.xml/route';
import { GET as sitemapChunkGet } from '../src/app/sitemap/[id]/route';
import { buildSitemapEntries, SITEMAP_CHUNK_SIZE, sitemapChunkCount } from '../src/lib/sitemap';

const ORIGIN = 'https://convert.aquilaxk.site';

function locsOf(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
}

describe('split sitemap index and URL coverage', () => {
  beforeEach(() => {
    vi.stubEnv('APP_ORIGIN', ORIGIN);
    vi.stubEnv('CAPTURE_WEBSITE_ENABLED', undefined as unknown as string);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('serves a sitemap index at /sitemap.xml that points at every chunk with edge caching', async () => {
    const res = await sitemapIndexGet();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/xml');
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300, stale-while-revalidate=600');
    const xml = await res.text();
    expect(xml).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');

    const expectedEntries = buildSitemapEntries();
    const expectedChunkCount = sitemapChunkCount(expectedEntries.length);
    expect(expectedChunkCount).toBeGreaterThan(1);
    expect(locsOf(xml)).toEqual(
      Array.from({ length: expectedChunkCount }, (_, index) => `${ORIGIN}/sitemap/${index}.xml`)
    );
  });

  it('keeps every chunk under the URL cap and covers the old URL set exactly once', async () => {
    const expectedEntries = buildSitemapEntries();
    const expectedUrls = expectedEntries.map((entry) => entry.url);
    const chunkCount = sitemapChunkCount(expectedEntries.length);
    const seen: string[] = [];

    for (let index = 0; index < chunkCount; index += 1) {
      const res = await sitemapChunkGet(new Request(`${ORIGIN}/sitemap/${index}.xml`), {
        params: Promise.resolve({ id: `${index}.xml` }),
      });
      expect(res.status, `chunk ${index}`).toBe(200);
      expect(res.headers.get('content-type'), `chunk ${index}`).toContain('application/xml');
      expect(res.headers.get('cache-control'), `chunk ${index}`).toBe(
        'public, max-age=0, s-maxage=300, stale-while-revalidate=600'
      );
      const xml = await res.text();
      expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
      expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
      const urls = locsOf(xml);
      expect(urls.length, `chunk ${index}`).toBeGreaterThan(0);
      expect(urls.length, `chunk ${index}`).toBeLessThanOrEqual(SITEMAP_CHUNK_SIZE);
      expect(seen.some((url) => urls.includes(url)), `chunk ${index} duplicates a URL`).toBe(false);
      seen.push(...urls);
    }

    expect(seen).toHaveLength(expectedUrls.length);
    expect(new Set(seen).size).toBe(new Set(expectedUrls).size);
    expect([...new Set(seen)].sort()).toEqual([...new Set(expectedUrls)].sort());
  });

  it('answers 404 for a chunk that does not exist or has a malformed name', async () => {
    const total = buildSitemapEntries().length;
    const chunkCount = sitemapChunkCount(total);
    for (const id of [`${chunkCount}.xml`, 'not-a-chunk.xml', '0']) {
      const res = await sitemapChunkGet(new Request(`${ORIGIN}/sitemap/${id}`), {
        params: Promise.resolve({ id }),
      });
      expect(res.status, id).toBe(404);
    }
  });
});
