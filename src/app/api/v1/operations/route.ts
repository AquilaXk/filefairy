import { NextRequest, NextResponse } from 'next/server';
import {
  ALLOWED_OPERATIONS_INCLUDES,
  buildOperationsCatalog,
  FORMATS_CACHE_HEADERS,
  FORMATS_NO_STORE_HEADERS,
  matchOperationsByName,
  type OperationsIncludeOption,
} from '@/lib/api/operations-catalog';
import { createProblemDetailsResponse } from '@/lib/api/problem-details';
import { getDeploymentRegion, guardRequestRegion, regionResponseHeaders } from '@/lib/api/region';
import { ENGINE_IDS, isEngineId } from '@/lib/conversions/engine-ids';
import { GRAPH_OPERATIONS } from '@/lib/jobs/graph-operations';
import { getFormatByExtension } from '@/lib/registry';

export const dynamic = 'force-dynamic';

const HTTP_BAD_REQUEST = 400;
const ALLOWED_INCLUDE_SET: ReadonlySet<string> = new Set(ALLOWED_OPERATIONS_INCLUDES);

function parseIncludeParam(
  raw: string | null
): { includes: Set<OperationsIncludeOption> } | { unknown: string } {
  const includes = new Set<OperationsIncludeOption>();
  if (raw === null || raw.trim() === '') return { includes };
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (!ALLOWED_INCLUDE_SET.has(token)) {
      return { unknown: part.trim() };
    }
    includes.add(token as OperationsIncludeOption);
  }
  return { includes };
}

/**
 * Public catalog of all 40 DAG graph operations with public names, categories, honest runtime
 * availability, credit billing rules, region metadata, and optional options schemas / engine versions.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const instance = req.nextUrl?.pathname || '/api/v1/operations';
  const regionMismatch = guardRequestRegion(req, instance);
  if (regionMismatch) return regionMismatch;

  const params = req.nextUrl.searchParams;
  const operationParam = params.get('operation');
  const inputFormatParam = params.get('input_format');
  const outputFormatParam = params.get('output_format');
  const engineParam = params.get('engine');
  const includeParam = params.get('include');

  if (operationParam !== null && matchOperationsByName(operationParam).length === 0) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown operation "${operationParam}".`,
      instance,
      undefined,
      undefined,
      undefined,
      undefined,
      { operations: [...GRAPH_OPERATIONS] }
    );
  }

  const inputFormat = inputFormatParam === null ? undefined : getFormatByExtension(inputFormatParam);
  if (inputFormatParam !== null && !inputFormat) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown input_format "${inputFormatParam}".`,
      instance
    );
  }

  const outputFormat = outputFormatParam === null ? undefined : getFormatByExtension(outputFormatParam);
  if (outputFormatParam !== null && !outputFormat) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown output_format "${outputFormatParam}".`,
      instance
    );
  }

  if (engineParam !== null && !isEngineId(engineParam)) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown engine "${engineParam}".`,
      instance,
      undefined,
      undefined,
      undefined,
      undefined,
      { engines: [...ENGINE_IDS] }
    );
  }

  const parsedInclude = parseIncludeParam(includeParam);
  if ('unknown' in parsedInclude) {
    return createProblemDetailsResponse(
      HTTP_BAD_REQUEST,
      `Unknown include value "${parsedInclude.unknown}".`,
      instance,
      undefined,
      undefined,
      undefined,
      undefined,
      { allowedIncludes: [...ALLOWED_OPERATIONS_INCLUDES] }
    );
  }

  const includeOptionsSchema = parsedInclude.includes.has('options_schema');
  const includeEngineVersions = parsedInclude.includes.has('engine_versions');

  const catalog = await buildOperationsCatalog({
    operation: operationParam ?? undefined,
    inputFormat,
    outputFormat,
    engine: engineParam ?? undefined,
    includeOptionsSchema,
    includeEngineVersions,
  });

  const headers: Record<string, string> = {
    ...(catalog.cacheable ? FORMATS_CACHE_HEADERS : FORMATS_NO_STORE_HEADERS),
    ...regionResponseHeaders(),
  };

  return NextResponse.json(
    {
      success: true,
      count: catalog.operations.length,
      region: getDeploymentRegion() ?? null,
      operations: catalog.operations,
      ...(includeEngineVersions ? { engines: catalog.engines } : {}),
      ...(catalog.pairs !== undefined ? { pairs: catalog.pairs } : {}),
    },
    { headers }
  );
}
