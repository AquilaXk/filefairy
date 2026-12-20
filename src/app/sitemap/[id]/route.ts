import { NextResponse } from 'next/server';
import { getSitemapChunkXml, SITEMAP_CACHE_HEADERS } from '@/lib/sitemap';

export const dynamic = 'force-dynamic';

const CHUNK_FILE_PATTERN = /^(\d+)\.xml$/;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

type ChunkRouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: ChunkRouteContext) {
  const { id } = await context.params;
  const match = CHUNK_FILE_PATTERN.exec(id);
  if (!match) {
    return new NextResponse('Not Found', { status: HTTP_NOT_FOUND, headers: { 'Content-Type': 'text/plain' } });
  }
  const xml = getSitemapChunkXml(Number(match[1]));
  if (xml === null) {
    return new NextResponse('Not Found', { status: HTTP_NOT_FOUND, headers: { 'Content-Type': 'text/plain' } });
  }
  return new NextResponse(xml, {
    status: HTTP_OK,
    headers: SITEMAP_CACHE_HEADERS,
  });
}
