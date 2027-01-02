/**
 * Normalizes an OpenAPI 3.1 document so both the full spec (`/api/openapi.json`) and public consumers /
 * external code generators (`/api/v1/openapi.json`, OpenAPI Generator, Kiota, openapi-typescript, Redocly,
 * openapi-python-client) receive a self-contained spec:
 *
 * 1. Replaces absolute component `$id` references (such as `https://easyconvert.local/schemas/...`) with
 *    local `#/components/schemas/<name>` references and drops `$id`.
 * 2. Hoists inline enums of `ConversionOptions` into distinct `components.schemas` entries (`ChannelsOfAudio`,
 *    `AudioChannels`, etc.) so property-name-based generators do not collide.
 * 3. Drops `const` literals on header parameter schemas (such as `Tus-Resumable: 1.0.0`) that break strict
 *    header generators while keeping the documented requirement in the description.
 * 4. Drops internal Ajv schema validation keywords (`x-filefairy-*`, `x-easyconvert-*`) so they never appear
 *    in published OpenAPI documents.
 * 5. When `dropInternal` is true (public document), drops operations marked `x-internal: true` and path
 *    items left without public operations.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const SCHEMA_REF_PREFIX = '#/components/schemas/';
const OPENAPI_HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const INTERNAL_SCHEMA_KEYWORD_PREFIXES = ['x-filefairy-', 'x-easyconvert-'] as const;

function isInternalSchemaKeyword(key: string): boolean {
  return INTERNAL_SCHEMA_KEYWORD_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: Json | undefined, where: string): JsonObject {
  if (!isObject(value)) throw new Error(`OpenAPI document has no object at ${where}`);
  return value;
}

function dropInternalOperations(paths: JsonObject): JsonObject {
  const kept: JsonObject = {};
  for (const [route, item] of Object.entries(paths)) {
    const pathItem = requireObject(item, route);
    const filtered: JsonObject = {};
    let publicOpCount = 0;
    for (const [key, value] of Object.entries(pathItem)) {
      if (OPENAPI_HTTP_METHODS.has(key.toLowerCase())) {
        if (!(isObject(value) && value['x-internal'] === true)) {
          filtered[key] = value;
          publicOpCount++;
        }
      } else {
        filtered[key] = value;
      }
    }
    if (publicOpCount > 0) kept[route] = filtered;
  }
  return kept;
}

function dropHeaderConst(node: Json): void {
  if (Array.isArray(node)) {
    for (const child of node) dropHeaderConst(child);
    return;
  }
  if (!isObject(node)) return;
  if (node.in === 'header' && isObject(node.schema)) delete node.schema.const;
  for (const child of Object.values(node)) dropHeaderConst(child);
}

function schemaIdToName(schemas: JsonObject): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, schema] of Object.entries(schemas)) {
    if (isObject(schema) && typeof schema.$id === 'string') names.set(schema.$id, name);
  }
  return names;
}

function localizeRefs(node: Json, names: Map<string, string>): Json {
  if (Array.isArray(node)) return node.map((child) => localizeRefs(child, names));
  if (!isObject(node)) return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$id' || isInternalSchemaKeyword(key)) continue;
    const name = key === '$ref' && typeof value === 'string' ? names.get(value) : undefined;
    out[key] = name === undefined ? localizeRefs(value, names) : SCHEMA_REF_PREFIX + name;
  }
  return out;
}

function pascalCase(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * Moves every inline enum property of an options schema, at any depth, into `components.schemas` and leaves a
 * local `$ref` behind. The component is named leaf first and then its parents (`ChannelsOfAudio`), so
 * `audioChannels` and `audio.channels` do not collide.
 */
function hoistInlineEnums(schemas: JsonObject, owner: JsonObject, parents: readonly string[]): void {
  const properties = owner.properties;
  if (!isObject(properties)) return;
  for (const [name, property] of Object.entries(properties)) {
    if (!isObject(property)) continue;
    if (Array.isArray(property.enum)) {
      const componentName = [name, ...parents].map(pascalCase).join('Of');
      schemas[componentName] = property;
      properties[name] = { $ref: SCHEMA_REF_PREFIX + componentName };
    } else {
      hoistInlineEnums(schemas, property, [name, ...parents]);
    }
  }
}

export interface NormalizeOpenApiOptions {
  /** Drop operations marked `x-internal: true` and path items left without public operations. */
  readonly dropInternal?: boolean;
}

/** Returns a fresh, self-contained OpenAPI 3.1 document without mutating the input document. */
export function normalizeOpenApiDocument<T extends object>(
  document: T,
  options: NormalizeOpenApiOptions = {},
): T {
  const source = requireObject(JSON.parse(JSON.stringify(document)) as Json, 'document');
  const components = requireObject(source.components, 'components');
  const names = schemaIdToName(requireObject(components.schemas, 'components.schemas'));
  const rawPaths = requireObject(source.paths, 'paths');
  const paths = options.dropInternal ? dropInternalOperations(rawPaths) : rawPaths;
  const localized = requireObject(localizeRefs({ ...source, paths }, names), 'document');
  const localizedSchemas = requireObject(
    requireObject(localized.components, 'components').schemas,
    'components.schemas',
  );
  hoistInlineEnums(
    localizedSchemas,
    requireObject(localizedSchemas.ConversionOptions, 'components.schemas.ConversionOptions'),
    [],
  );
  dropHeaderConst(localized);
  // Boundary cast: deep JSON clone preserves the structural OpenAPI document shape T after ref normalization.
  return localized as unknown as T;
}

/** Returns a fresh, self-contained public OpenAPI 3.1 document without mutating the input document. */
export function normalizePublicOpenApiDocument<T extends object>(document: T): T {
  return normalizeOpenApiDocument(document, { dropInternal: true });
}
