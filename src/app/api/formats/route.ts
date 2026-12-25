import { NextRequest, NextResponse } from 'next/server';
import { getAllFormats, getFormatByExtension, getFormatsByCategory, CATEGORIES, CATEGORY_ORDER } from '@/lib/registry';
import type { FormatCategory } from '@/lib/types';
import { CAPTURE_OUTPUT_FORMATS, websiteCaptureEnabled } from '@/lib/capture/capture-enabled';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { isEngineId, type EngineId } from '@/lib/conversions/engine-ids';
import {
  buildFormatPairs,
  FORMATS_CACHE_HEADERS,
  FORMATS_NO_STORE_HEADERS,
  resolveDeploymentEngines,
} from '@/lib/api/operations-catalog';
import type { EngineDescription } from '@/worker/engine-registry';

export const dynamic = 'force-dynamic';

const HTTP_BAD_REQUEST = 400;

/**
 * The format catalogue, with the engines of the deployment. `category` narrows `formats` and `count` to one category
 * (and, without `source`, the sources the pairs iterate); `source` and `target` (formats by extension) list the engines of
 * each pair they select, and `engine` keeps the pairs that list it: `?source=docx&target=pdf` is one pair, `?source=pdf`
 * every target of PDF.
 */
export async function GET(req: NextRequest) {
  const formats = getAllFormats();
  const { engines, cacheable } = await resolveDeploymentEngines();
  const cacheHeaders = cacheable ? FORMATS_CACHE_HEADERS : FORMATS_NO_STORE_HEADERS;
  const engineById = new Map<EngineId, EngineDescription>(engines.map((entry) => [entry.id, entry]));
  const params = req.nextUrl.searchParams;
  const sourceParam = params.get('source');
  const targetParam = params.get('target');
  const engineParam = params.get('engine');
  const categoryParam = params.get('category');
  const instance = req.nextUrl.pathname;
  const category = categoryParam === null ? undefined : categoryParam.toLowerCase();
  if (category !== undefined && !CATEGORY_ORDER.includes(category as FormatCategory)) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown category "${categoryParam}".`,
      instance,
      undefined,
      undefined,
      undefined,
      undefined,
      { categories: [...CATEGORY_ORDER] }
    );
  }
  const displayedFormats = category === undefined ? formats : getFormatsByCategory(category as FormatCategory);
  const capture = { website: { enabled: websiteCaptureEnabled(), formats: CAPTURE_OUTPUT_FORMATS } };
  const body = { success: true, count: displayedFormats.length, categories: CATEGORIES, formats: displayedFormats, engines, capture };
  if (sourceParam === null && targetParam === null && engineParam === null) {
    return NextResponse.json(body, { headers: cacheHeaders });
  }

  const source = sourceParam === null ? undefined : getFormatByExtension(sourceParam);
  if (sourceParam !== null && !source) return createProblemDetailsResponse(HTTP_BAD_REQUEST, `Unknown source format "${sourceParam}".`, instance);
  const target = targetParam === null ? undefined : getFormatByExtension(targetParam);
  if (targetParam !== null && !target) return createProblemDetailsResponse(HTTP_BAD_REQUEST, `Unknown target format "${targetParam}".`, instance);
  if (engineParam !== null && !isEngineId(engineParam)) {
    return createProblemDetailsResponse(HTTP_BAD_REQUEST, `Unknown engine "${engineParam}".`, instance, undefined, undefined, undefined, undefined, { engines: engines.map((e) => e.id) });
  }

  const pairs = buildFormatPairs({
    source,
    target,
    displayedFormats,
    engineFilter: engineParam ?? undefined,
    engineById,
  });
  return NextResponse.json({ ...body, pairs }, { headers: cacheHeaders });
}
