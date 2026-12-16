import { NextResponse } from 'next/server';
import {
  buildSitemapEntries,
  getSitemapOrigin,
  renderSitemapIndex,
  SITEMAP_CACHE_HEADERS,
  sitemapChunkCount,
} from '@/lib/sitemap';

export const dynamic = 'force-dynamic';

export async function GET() {
  const entries = buildSitemapEntries();
  const chunkCount = sitemapChunkCount(entries.length);
  return new NextResponse(renderSitemapIndex(getSitemapOrigin(), chunkCount), {
    status: 200,
    headers: SITEMAP_CACHE_HEADERS,
  });
}
