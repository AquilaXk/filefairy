import { NextRequest, NextResponse } from 'next/server';
import { getAllFormats, getFormatByExtension, getFormatsByCategory, CATEGORIES, CATEGORY_ORDER } from '@/lib/registry';
import type { FormatCategory } from '@/lib/types';
import { CAPTURE_OUTPUT_FORMATS, websiteCaptureEnabled } from '@/lib/capture/capture-enabled';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { BUILT_IN_ENGINE, ENGINE_IDS, ENGINE_NAMES, isEngineId, type EngineId } from '@/lib/conversions/engine-ids';
import { getLiveWorkerEngines, isQueueOnlyWebMode } from '@/lib/queue/worker-presence';
import { buildEngineOptionsSchema, buildPairOptionsSchema } from '@/lib/api/format-option-schemas';
import {
  buildEngineVersions,
  describeEngines,
  enginesForPair,
  installedEngineVersion,
  type EngineDescription,
} from '@/worker/engine-registry';

export const dynamic = 'force-dynamic';

const HTTP_BAD_REQUEST = 400;
const FORMATS_CACHE_HEADERS = { 'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' };
const FORMATS_NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/**
 * Resolves the engines offered by this deployment. In `WEB_EXECUTION_MODE=queue-only` (`webslim`),
 * reads the native engine inventory published by live worker replicas over Redis so stateless web
 * containers report accurate worker availability and versions instead of local binary absence.
 */
async function resolveDeploymentEngines(): Promise<{ engines: EngineDescription[]; cacheable: boolean }> {
  if (isQueueOnlyWebMode()) {
    const fleet = await getLiveWorkerEngines();
    if (fleet !== null) {
      const builtInVersion = await installedEngineVersion(BUILT_IN_ENGINE);
      return {
        cacheable: true,
        engines: ENGINE_IDS.map((id) => {
          if (id === BUILT_IN_ENGINE) {
            return {
              id,
              name: ENGINE_NAMES[id],
              installed: true,
              ...(builtInVersion === undefined ? {} : { version: builtInVersion }),
              versions: buildEngineVersions(builtInVersion),
            };
          }
          const entry = fleet.get(id);
          return {
            id,
            name: ENGINE_NAMES[id],
            installed: entry?.installed ?? false,
            ...(entry?.version === undefined ? {} : { version: entry.version }),
            versions: buildEngineVersions(entry?.versions ?? buildEngineVersions(entry?.version)),
          };
        }),
      };
    }
    return { engines: await describeEngines(), cacheable: false };
  }
  return { engines: await describeEngines(), cacheable: true };
}

/** The engines of one pair, each with its installed version and whether its program is installed on the serving tier. */
function pairEntry(source: string, target: string, engineById: ReadonlyMap<EngineId, EngineDescription>) {
  const formatAvailable =
    getFormatByExtension(source)?.available !== false &&
    getFormatByExtension(target)?.available !== false;
  const pairEngines = enginesForPair(source, target);
  const engines = pairEngines.map(({ id, default: isDefault }) => {
    const info = engineById.get(id);
    return {
      id,
      name: ENGINE_NAMES[id],
      ...(info?.version === undefined ? {} : { version: info.version }),
      versions: info?.versions ?? [],
      default: isDefault,
      available: formatAvailable && (info?.installed ?? false),
      optionsSchema: buildEngineOptionsSchema(source, target, id),
    };
  });
  const optionsSchema = buildPairOptionsSchema(source, target, pairEngines.map((entry) => entry.id));
  return { source, target, optionsSchema, engines };
}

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

  const pairs = [];
  for (const def of source ? [source] : displayedFormats) {
    for (const targetId of def.targetFormats) {
      if (target && targetId !== target.id) continue;
      const entry = pairEntry(def.id, targetId, engineById);
      if (engineParam === null || entry.engines.some((e) => e.id === engineParam)) pairs.push(entry);
    }
  }
  return NextResponse.json({ ...body, pairs }, { headers: cacheHeaders });
}
