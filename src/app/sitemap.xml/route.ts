import { NextResponse } from 'next/server';
import { getSitemapIndexXml, SITEMAP_CACHE_HEADERS } from '@/lib/sitemap';

export const dynamic = 'force-dynamic';

export async function GET() {
  return new NextResponse(getSitemapIndexXml(), {
    status: 200,
    headers: SITEMAP_CACHE_HEADERS,
  });
}
