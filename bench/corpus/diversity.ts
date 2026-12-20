/**
 * Structured diversity corpus manifest (`bench/corpus/diversity-manifest.json`).
 *
 * Covers every format category across four fuzzing-inspired variation axes:
 *   - size:     multi-record / multi-slide / larger valid inputs
 *   - encoding: alternate bit depths, charsets (UTF-16LE BOM, UTF-8 BOM, Windows-1251, UTF-8 ZIP flag 11), CRLF, multi-script text
 *   - corrupt:  truncated headers, malformed structures, and invalid lengths that MUST fail closed with a typed 4xx error
 *   - boundary: minimal legal dimensions (1x1 image, 1-frame video, 1-cell sheet, empty archive, 1-ms cue, blank slide, deep JSON)
 *
 * Pattern provenance (behaviour only, no third-party code copied): AFL++ / LLVM libFuzzer seed-corpus axis taxonomy and
 * Project Wycheproof explicit valid/invalid test-vector expectations (all Apache-2.0).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DIVERSITY_MANIFEST_SCHEMA = 1;
export const DIVERSITY_MANIFEST_PATH = path.join(__dirname, 'diversity-manifest.json');
export const DIVERSITY_AXES = ['size', 'encoding', 'corrupt', 'boundary'] as const;
export type DiversityAxis = (typeof DIVERSITY_AXES)[number];
export type DiversityExpectation = 'valid' | 'typed-error';

/** Fail-closed bounds on manifest size and entry count when parsing untrusted or edited JSON. */
export const MAX_DIVERSITY_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_DIVERSITY_ENTRIES = 2_000;
export const ALLOWED_TYPED_ERROR_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);

const AXIS_SET: ReadonlySet<string> = new Set(DIVERSITY_AXES);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SAFE_FORMAT = /^[a-z0-9][a-z0-9.-]{0,31}$/;
const SAFE_REL_FILE = /^diversity\/[a-z0-9_-]+\/[a-z0-9._-]+$/;

export interface DiversitySource {
  id: string;
  description: string;
  licence: string;
}

export interface DiversityEntry {
  id: string;
  category: string;
  format: string;
  axis: DiversityAxis;
  variant: string;
  description: string;
  /** Relative path under `bench/corpus/`, e.g. `diversity/image/png-boundary-1x1.png`. */
  file: string;
  bytes: number;
  sha256: string;
  source: string;
  licence: string;
  expectOutcome: DiversityExpectation;
  /** Required when `expectOutcome === 'typed-error'`; forbidden when `expectOutcome === 'valid'`. */
  expectedHttpStatuses?: number[];
  /** Recommended target format when probing this fixture directly. */
  sampleTarget: string;
}

export interface DiversityManifest {
  schema: number;
  totalBytes: number;
  axes: DiversityAxis[];
  sources: DiversitySource[];
  entries: DiversityEntry[];
}

export class DiversityManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiversityManifestError';
  }
}

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DiversityManifestError(`${label} must be a non-empty string`);
  }
  return value;
}

function checkEntry(raw: unknown, sources: ReadonlySet<string>, seenIds: Set<string>, seenFiles: Set<string>): DiversityEntry {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DiversityManifestError('manifest entry must be an object');
  }
  const entry = raw as Record<string, unknown>;
  const id = assertNonEmptyString(entry.id, 'entry.id');
  if (!SAFE_ID.test(id)) throw new DiversityManifestError(`entry id ${JSON.stringify(id)} is not a safe identifier`);
  if (seenIds.has(id)) throw new DiversityManifestError(`duplicate diversity entry id ${id}`);
  seenIds.add(id);

  const category = assertNonEmptyString(entry.category, `${id}.category`);
  if (!SAFE_ID.test(category)) throw new DiversityManifestError(`${id}: invalid category ${JSON.stringify(category)}`);

  const format = assertNonEmptyString(entry.format, `${id}.format`);
  if (!SAFE_FORMAT.test(format)) throw new DiversityManifestError(`${id}: invalid format ${JSON.stringify(format)}`);

  const sampleTarget = assertNonEmptyString(entry.sampleTarget, `${id}.sampleTarget`);
  if (!SAFE_FORMAT.test(sampleTarget)) throw new DiversityManifestError(`${id}: invalid sampleTarget ${JSON.stringify(sampleTarget)}`);

  const axis = assertNonEmptyString(entry.axis, `${id}.axis`);
  if (!AXIS_SET.has(axis)) throw new DiversityManifestError(`${id}: unknown axis ${JSON.stringify(axis)}`);

  const variant = assertNonEmptyString(entry.variant, `${id}.variant`);
  if (!SAFE_ID.test(variant)) throw new DiversityManifestError(`${id}: invalid variant ${JSON.stringify(variant)}`);

  const description = assertNonEmptyString(entry.description, `${id}.description`);
  const file = assertNonEmptyString(entry.file, `${id}.file`);
  if (!SAFE_REL_FILE.test(file) || file.includes('..')) {
    throw new DiversityManifestError(`${id}: file path ${JSON.stringify(file)} must stay under diversity/<category>/<name>`);
  }
  if (seenFiles.has(file)) throw new DiversityManifestError(`${id}: duplicate file path ${file}`);
  seenFiles.add(file);

  const bytes = entry.bytes;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new DiversityManifestError(`${id}: bytes must be a non-negative integer`);
  }
  const sha256 = assertNonEmptyString(entry.sha256, `${id}.sha256`);
  if (!SHA256_HEX.test(sha256)) throw new DiversityManifestError(`${id}: sha256 must be 64 lower-case hex digits`);

  const source = assertNonEmptyString(entry.source, `${id}.source`);
  if (!sources.has(source)) throw new DiversityManifestError(`${id}: unknown source ${source}`);

  const licence = assertNonEmptyString(entry.licence, `${id}.licence`);
  const expectOutcome = entry.expectOutcome;
  if (expectOutcome !== 'valid' && expectOutcome !== 'typed-error') {
    throw new DiversityManifestError(`${id}: expectOutcome must be "valid" or "typed-error"`);
  }

  let expectedHttpStatuses: number[] | undefined;
  if (expectOutcome === 'typed-error') {
    if (!Array.isArray(entry.expectedHttpStatuses) || entry.expectedHttpStatuses.length === 0) {
      throw new DiversityManifestError(`${id}: typed-error entry must list expectedHttpStatuses`);
    }
    expectedHttpStatuses = entry.expectedHttpStatuses.map((code) => {
      if (typeof code !== 'number' || !ALLOWED_TYPED_ERROR_STATUSES.has(code)) {
        throw new DiversityManifestError(`${id}: expectedHttpStatuses must contain only 400, 413, 415, or 422, got ${String(code)}`);
      }
      return code;
    });
  } else if (entry.expectedHttpStatuses !== undefined) {
    throw new DiversityManifestError(`${id}: valid entry must not specify expectedHttpStatuses`);
  }

  return {
    id,
    category,
    format,
    axis: axis as DiversityAxis,
    variant,
    description,
    file,
    bytes,
    sha256,
    source,
    licence,
    expectOutcome,
    ...(expectedHttpStatuses === undefined ? {} : { expectedHttpStatuses }),
    sampleTarget,
  };
}

/** Parses and strictly validates a diversity corpus manifest JSON string (fail closed on bounds or schema faults). */
export function parseDiversityManifest(json: string): DiversityManifest {
  if (Buffer.byteLength(json, 'utf8') > MAX_DIVERSITY_MANIFEST_BYTES) {
    throw new DiversityManifestError(`diversity manifest exceeds ${MAX_DIVERSITY_MANIFEST_BYTES} bytes`);
  }
  const raw = JSON.parse(json) as Partial<DiversityManifest>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new DiversityManifestError('diversity manifest root must be an object');
  }
  if (raw.schema !== DIVERSITY_MANIFEST_SCHEMA) {
    throw new DiversityManifestError(`diversity manifest schema ${String(raw.schema)}, expected ${DIVERSITY_MANIFEST_SCHEMA}`);
  }
  if (!Array.isArray(raw.axes) || raw.axes.length !== DIVERSITY_AXES.length || !DIVERSITY_AXES.every((axis) => raw.axes!.includes(axis))) {
    throw new DiversityManifestError(`diversity manifest axes must equal [${DIVERSITY_AXES.join(', ')}]`);
  }
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    throw new DiversityManifestError('diversity manifest must declare at least one source');
  }
  const sourceIds = new Set<string>();
  const sources: DiversitySource[] = raw.sources.map((src) => {
    const id = assertNonEmptyString(src?.id, 'source.id');
    if (!SAFE_ID.test(id)) throw new DiversityManifestError(`source id ${JSON.stringify(id)} is not a safe identifier`);
    if (sourceIds.has(id)) throw new DiversityManifestError(`duplicate source id ${id}`);
    sourceIds.add(id);
    return {
      id,
      description: assertNonEmptyString(src?.description, `source ${id}.description`),
      licence: assertNonEmptyString(src?.licence, `source ${id}.licence`),
    };
  });
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new DiversityManifestError('diversity manifest must contain at least one entry');
  }
  if (raw.entries.length > MAX_DIVERSITY_ENTRIES) {
    throw new DiversityManifestError(`diversity manifest has ${raw.entries.length} entries, limit ${MAX_DIVERSITY_ENTRIES}`);
  }
  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  const entries = raw.entries.map((item) => checkEntry(item, sourceIds, seenIds, seenFiles));
  const computedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (raw.totalBytes !== computedBytes) {
    throw new DiversityManifestError(`totalBytes ${String(raw.totalBytes)} does not match sum of entries (${computedBytes})`);
  }
  return { schema: DIVERSITY_MANIFEST_SCHEMA, totalBytes: computedBytes, axes: [...DIVERSITY_AXES], sources, entries };
}

export function readDiversityManifest(file = DIVERSITY_MANIFEST_PATH): DiversityManifest {
  const stat = fs.statSync(file);
  if (stat.size > MAX_DIVERSITY_MANIFEST_BYTES) {
    throw new DiversityManifestError(`${file} exceeds ${MAX_DIVERSITY_MANIFEST_BYTES} bytes`);
  }
  return parseDiversityManifest(fs.readFileSync(file, 'utf8'));
}

/** Verifies every entry in `manifest` exists under `corpusDir` with exact byte count and SHA-256 digest. */
export function verifyDiversityFiles(manifest: DiversityManifest, corpusDir: string = __dirname): string[] {
  const errors: string[] = [];
  const root = path.resolve(corpusDir);
  for (const entry of manifest.entries) {
    const target = path.resolve(root, entry.file);
    if (!target.startsWith(`${root}${path.sep}`)) {
      errors.push(`${entry.id}: resolved path escapes corpusDir`);
      continue;
    }
    if (!fs.existsSync(target)) {
      errors.push(`${entry.id}: missing file ${entry.file}`);
      continue;
    }
    const data = fs.readFileSync(target);
    if (data.length !== entry.bytes) {
      errors.push(`${entry.id}: expected ${entry.bytes} bytes, found ${data.length}`);
    }
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== entry.sha256) {
      errors.push(`${entry.id}: sha256 mismatch (${digest} !== ${entry.sha256})`);
    }
  }
  return errors;
}

/** Returns the set of variation axes covered per format category. */
export function axisCoverageByCategory(manifest: DiversityManifest): Map<string, Set<DiversityAxis>> {
  const map = new Map<string, Set<DiversityAxis>>();
  for (const entry of manifest.entries) {
    const set = map.get(entry.category) ?? new Set<DiversityAxis>();
    set.add(entry.axis);
    map.set(entry.category, set);
  }
  return map;
}
