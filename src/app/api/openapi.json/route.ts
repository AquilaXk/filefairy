import { NextResponse } from 'next/server';
import { buildOpenApiJson } from '@/lib/api/openapi';

export const dynamic = 'force-dynamic';

export async function GET() {
  return new NextResponse(buildOpenApiJson(), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400',
    },
  });
}
