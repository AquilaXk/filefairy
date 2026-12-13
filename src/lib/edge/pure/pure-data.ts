/**
 * Pure Isomorphic Data Converter (Level 0 Fast-Path)
 *
 * Implements client-safe parsing and conversion across CSV, TSV, JSON, and YAML
 * with zero Node.js/native dependencies (strictly zero pdfkit or office imports).
 */

import { unparseDelimited as formatDelimited } from '../../conversions/delimited-codec';
import { UTF8_DECODER, UTF8_ENCODER } from '../../text/decoders';
import { parseDocument as parseYamlDocument, stringify as stringifyYaml, visit as visitYaml } from 'yaml';
import { detectDelimiter, nominalDelimiter, parseDelimitedRecords } from '../../conversions/delimited-detect';
import { FORMULA_TRIGGER } from '../../conversions/delimited-rules';

export interface PureDataResult {
  data: Uint8Array;
  text: string;
  mimeType: string;
  extension: string;
}

export interface PureDataOptions {
  delimiter?: string;
  escapeFormulas?: boolean;
}

const MAX_YAML_ALIAS_COUNT = 100;
const YAML_EXPANSION_FACTOR = 10;
const YAML_MIN_EXPANDED_VALUES = 100_000;
const MAX_YAML_DEPTH = 128;

function assertBoundedYamlExpansion(root: unknown, maxValues: number): void {
  const stack: Array<{ node: unknown; depth: number; ancestors: Set<object> }> = [
    { node: root, depth: 0, ancestors: new Set() },
  ];
  let expanded = 0;
  while (stack.length > 0) {
    const frame = stack.pop()!;
    expanded++;
    if (expanded > maxValues) {
      throw new Error(`alias expansion exceeds value limit (${maxValues})`);
    }
    const { node, depth, ancestors } = frame;
    if (typeof node !== 'object' || node === null) continue;
    if (ancestors.has(node)) {
      throw new Error('circular alias reference detected');
    }
    if (depth >= MAX_YAML_DEPTH) {
      throw new Error(`nesting depth exceeds limit (${MAX_YAML_DEPTH})`);
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(node);
    const children = Array.isArray(node) ? node : Object.values(node);
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], depth: depth + 1, ancestors: nextAncestors });
    }
  }
}

function loadBoundedYaml(textContent: string): unknown {
  const doc = parseYamlDocument(textContent, { merge: true });
  if (doc.errors.length > 0) {
    throw new Error(doc.errors[0].message);
  }
  let aliases = 0;
  let sourceNodes = 0;
  visitYaml(doc, {
    Alias() {
      aliases += 1;
      sourceNodes += 1;
      if (aliases > MAX_YAML_ALIAS_COUNT) {
        throw new Error(`alias count exceeds limit (${MAX_YAML_ALIAS_COUNT})`);
      }
    },
    Scalar() {
      sourceNodes += 1;
    },
    Map() {
      sourceNodes += 1;
    },
    Seq() {
      sourceNodes += 1;
    },
  });
  const loaded = doc.toJS({ maxAliasCount: -1 });
  if (aliases > 0) {
    const maxExpanded = Math.max(YAML_MIN_EXPANDED_VALUES, sourceNodes * YAML_EXPANSION_FACTOR);
    assertBoundedYamlExpansion(loaded, maxExpanded);
  }
  return loaded;
}

function unparseDelimited(
  arrayData: Record<string, unknown>[],
  delimiter: string,
  options: PureDataOptions
): string {
  return formatDelimited(arrayData, {
    delimiter,
    escapeFormulae: options.escapeFormulas === false ? false : FORMULA_TRIGGER,
  });
}

const SUPPORTED_DATA_SOURCES = new Set(['csv', 'tsv', 'tab', 'json', 'yaml', 'yml']);
const SUPPORTED_DATA_TARGETS = new Set(['csv', 'tsv', 'tab', 'json', 'yaml', 'yml', 'txt']);

const MIME_MAP: Record<string, string> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  tab: 'text/tab-separated-values',
  json: 'application/json',
  yaml: 'application/x-yaml',
  yml: 'application/x-yaml',
  txt: 'text/plain',
};

/**
 * Checks whether the source and target formats are supported by the pure data engine.
 */
export function isPureDataConvertible(sourceFormat: string, targetFormat: string): boolean {
  const src = sourceFormat.toLowerCase();
  const tgt = targetFormat.toLowerCase();
  return SUPPORTED_DATA_SOURCES.has(src) && SUPPORTED_DATA_TARGETS.has(tgt);
}

function parsePureDataInput(textContent: string, src: string, options: PureDataOptions): unknown {
  if (src === 'csv' || src === 'tsv' || src === 'tab') {
    // The server's reader: the same delimiter detection, own-property records, header renaming
    // and fail-closed DataParseError for any quote or field-count problem.
    const delimiter = options.delimiter ?? detectDelimiter(textContent, nominalDelimiter(src));
    return parseDelimitedRecords(textContent, delimiter, src).records;
  }
  if (src === 'json') {
    try {
      return JSON.parse(textContent);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Invalid JSON';
      throw new Error(`JSON parsing failed: ${msg}`);
    }
  }
  if (src === 'yaml' || src === 'yml') {
    try {
      return loadBoundedYaml(textContent);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Invalid YAML';
      throw new Error(`YAML parsing failed: ${msg}`);
    }
  }
  throw new Error(`Unsupported source data format: ${src}`);
}

function normalizeRowsForDelimited(intermediate: unknown): Record<string, unknown>[] {
  if (Array.isArray(intermediate)) {
    return intermediate.map((item) =>
      typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : { value: item }
    );
  }
  if (typeof intermediate === 'object' && intermediate !== null) {
    return [intermediate as Record<string, unknown>];
  }
  if (intermediate !== undefined) {
    return [{ value: intermediate }];
  }
  return [];
}

function serializePureDataOutput(intermediate: unknown, tgt: string, options: PureDataOptions): string {
  if (tgt === 'json') {
    return JSON.stringify(intermediate ?? {}, null, 2);
  }
  if (tgt === 'yaml' || tgt === 'yml') {
    return stringifyYaml(intermediate ?? {});
  }
  if (tgt === 'csv' || tgt === 'tsv' || tgt === 'tab') {
    const targetDelim = tgt === 'tsv' || tgt === 'tab' ? '\t' : ',';
    return unparseDelimited(normalizeRowsForDelimited(intermediate), targetDelim, options);
  }
  if (tgt === 'txt') {
    return typeof intermediate === 'string'
      ? intermediate
      : JSON.stringify(intermediate ?? '', null, 2);
  }
  throw new Error(`Unsupported target data format: ${tgt}`);
}

/**
 * Executes isomorphic zero-dependency conversion between structured data formats.
 */
export function convertPureData(
  input: string | Uint8Array,
  sourceFormat: string,
  targetFormat: string,
  options: PureDataOptions = {}
): PureDataResult {
  const src = sourceFormat.toLowerCase();
  const tgt = targetFormat.toLowerCase();

  if (!isPureDataConvertible(src, tgt)) {
    throw new Error(`Pure data engine does not support conversion from '${src}' to '${tgt}'.`);
  }

  const textContent = typeof input === 'string' ? input : UTF8_DECODER.decode(input);
  const intermediate = parsePureDataInput(textContent, src, options);
  const outputText = serializePureDataOutput(intermediate, tgt, options);

  const data = UTF8_ENCODER.encode(outputText);
  const mimeType = MIME_MAP[tgt] || 'text/plain';

  return {
    data,
    text: outputText,
    mimeType,
    extension: tgt === 'tab' ? 'tsv' : tgt,
  };
}
