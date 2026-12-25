import fs from 'node:fs';
import { resolve } from 'node:path';
import { MAX_ACCEPTED_SLOWDOWNS, MAX_GAP_ENTRIES, MAX_JSON_BYTES, PARITY_SCHEMA_VERSION, SPEED_HISTORY_MAX_POINTS } from './speed-config';
import { ReportSchemaError } from './errors';
import type { SpeedHistoryPoint } from './speed-history';

/**
 * Rows that are below the reference tool today, each with the entry of docs/policy-decisions.md that records it.
 *
 * A quality row listed here is "tracked" the way an expected failure of a conformance suite is: the entry records the
 * value the row has (`recorded`) and the reference's value then (`reference`). The row passes while it is not worse than
 * the record by more than its own allowance; a worse value fails, and so does a better one that is still below the
 * reference, because the entry must then be tightened (or removed once the row passes the normal rule). The direction
 * and the allowance are the row's own, so the entry repeats neither. An entry excuses no other row.
 *
 * A speed (throughput) row listed here is "tracked": being below the reference does not fail it, but getting slower
 * than its history does (the upper bound of its speed-ratio interval below the lower edge of the one-sided prediction
 * bound over the `history` of CI-measured ratios, bench/speed-history.ts; with too few points it is only reported),
 * and a tracked row that reaches parity is reported so its entry can be removed. A speed row that is not listed has to
 * pass the parity rule outright.
 */

export interface GapEntry {
  /** Row id `<family>/<case>/<metric>`. */
  id: string;
  /** The number of the entry of docs/policy-decisions.md that records the gap; every entry has one, and the heading must exist. */
  entry: number;
  /** Speed rows: the latest recorded speed ratio (reference time / our time), for display. Quality rows: null. */
  ratio: number | null;
  note: string;
  /** Quality rows only: our value of the row when the gap was recorded; the row may not get worse than this by more than its allowance. */
  recorded?: number;
  /** Quality rows only: the reference tool's value of the row when the gap was recorded, for the reader. */
  reference?: number;
  /** Speed rows: the median ratios of the latest CI runs, oldest first, written by `bench:refresh-speed` only. */
  history?: SpeedHistoryPoint[];
}

const THROUGHPUT_SUFFIX = '/throughput';
export const isSpeedRowId = (id: string): boolean => id.endsWith(THROUGHPUT_SUFFIX);

/** A quality entry that carries its record: the only kind that judges a row. */
export type QualityGap = GapEntry & { recorded: number; reference: number };
export const isQualityGap = (gap: GapEntry | null): gap is QualityGap => gap !== null && gap.recorded !== undefined && gap.reference !== undefined;

/**
 * An intended slowdown against the base, acknowledged as a performance-alert triage marks an alert "acknowledged": the row
 * got slower than its base on purpose, and the entry names the policy entry that records the trade-off. It excuses
 * `speed-slower-than-base` for the change that wrote that policy entry (the pair of row and `entry` is what tells a new
 * acknowledgement from one the base already holds) and only while the head is not credibly below the reference. Once that change has merged the base holds the entry and it excuses nothing; the run flags it so the next
 * bench change removes it (bench/parity.ts, `acknowledgement-unused`).
 */
export interface AcceptedSlowdown {
  /** Speed row id `<family>/<case>/throughput`. */
  id: string;
  /** The number of the entry of docs/policy-decisions.md that records why the slowdown is accepted. */
  entry: number;
  /** One line: what the row gets in return. */
  reason: string;
}

export interface GapFile {
  schemaVersion: number;
  gaps: GapEntry[];
  /** Absent when the file acknowledges nothing. */
  acceptedSlowdowns?: AcceptedSlowdown[];
}

const ROW_ID_PATTERN = /^[a-z][a-z-]*\/[^/]+\/[a-z0-9_]+$/;

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;

const RUN_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function validateHistory(value: unknown, path: string): SpeedHistoryPoint[] {
  if (!Array.isArray(value)) throw new ReportSchemaError(`parity gaps: ${path} must be an array`);
  if (value.length > SPEED_HISTORY_MAX_POINTS) throw new ReportSchemaError(`parity gaps: ${path} holds at most ${SPEED_HISTORY_MAX_POINTS} points`);
  const points = (value as unknown[]).map((item, index): SpeedHistoryPoint => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new ReportSchemaError(`parity gaps: ${path}[${index}] must be an object`);
    const point = item as Record<string, unknown>;
    if (typeof point.ratio !== 'number' || !Number.isFinite(point.ratio) || point.ratio <= 0) throw new ReportSchemaError(`parity gaps: ${path}[${index}].ratio must be a positive speed ratio`);
    if (typeof point.at !== 'string' || !RUN_TIME_PATTERN.test(point.at)) throw new ReportSchemaError(`parity gaps: ${path}[${index}].at must be the UTC time of the run, like 2026-10-09T02:00:00.000Z`);
    if (point.commit === undefined) return { ratio: point.ratio, at: point.at };
    if (typeof point.commit !== 'string' || !COMMIT_PATTERN.test(point.commit)) throw new ReportSchemaError(`parity gaps: ${path}[${index}].commit must be the hexadecimal sha of the commit the run measured`);
    return { ratio: point.ratio, at: point.at, commit: point.commit };
  });
  for (let index = 1; index < points.length; index++) {
    if (points[index - 1].at >= points[index].at) throw new ReportSchemaError(`parity gaps: ${path} must be ordered by run time, oldest first, one point per run`);
  }
  return points;
}

const RECORD_FIELDS = ['recorded', 'reference'] as const;

/** The record of a quality entry (both values, finite), or nothing for a speed entry, which must not carry one. */
function validateRecord(entry: Record<string, unknown>, path: string, speedRow: boolean): Pick<GapEntry, 'recorded' | 'reference'> {
  const record: Pick<GapEntry, 'recorded' | 'reference'> = {};
  for (const field of RECORD_FIELDS) {
    const value = entry[field];
    if (speedRow) {
      if (value !== undefined) throw new ReportSchemaError(`parity gaps: ${path}.${field} is only for quality rows, and ${entry.id as string} is a speed row`);
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ReportSchemaError(`parity gaps: ${path}.${field} must be a finite number for the quality row ${entry.id as string}`);
    } else {
      record[field] = value;
    }
  }
  return record;
}

const ACCEPTED_FIELDS: ReadonlySet<string> = new Set(['id', 'entry', 'reason']);

const POLICY_FILE = resolve(__dirname, '..', 'docs', 'policy-decisions.md');
const POLICY_SHARDS_DIR = resolve(__dirname, '..', 'docs', 'policy-decisions');
const POLICY_HEADING = /^## (\d+)\. /gm;

let policyEntries: ReadonlySet<number> | undefined;

function policyMarkdownFiles(): string[] {
  const files = [POLICY_FILE];
  if (fs.existsSync(POLICY_SHARDS_DIR)) {
    for (const name of fs.readdirSync(POLICY_SHARDS_DIR).sort()) {
      if (name.endsWith('.md')) files.push(resolve(POLICY_SHARDS_DIR, name));
    }
  }
  return files;
}

/** The numbers of the `## <n>.` headings of docs/policy-decisions.md and its shards. A missing or unreadable index throws: an entry cannot be checked against nothing. */
function policyEntryNumbers(): ReadonlySet<number> {
  if (!policyEntries) {
    const numbers = new Set<number>();
    for (const file of policyMarkdownFiles()) {
      for (const match of fs.readFileSync(file, 'utf8').matchAll(POLICY_HEADING)) {
        numbers.add(Number(match[1]));
      }
    }
    policyEntries = numbers;
  }
  return policyEntries;
}

function policyEntry(entry: Record<string, unknown>, path: string, known: ReadonlySet<number> | undefined): number {
  const value = entry.entry;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ReportSchemaError(`parity gaps: ${path}.entry must be a positive integer, the number of the entry of docs/policy-decisions.md that records it`);
  }
  if (known && !known.has(value)) throw new ReportSchemaError(`parity gaps: ${path}.entry ${value} has no heading "## ${value}." in docs/policy-decisions.md; write the entry first`);
  return value;
}

function validateAcceptedSlowdowns(value: unknown, gapIds: ReadonlySet<string>, known: ReadonlySet<number> | undefined): AcceptedSlowdown[] {
  if (!Array.isArray(value)) throw new ReportSchemaError('parity gaps: acceptedSlowdowns must be an array');
  if (value.length > MAX_ACCEPTED_SLOWDOWNS) throw new ReportSchemaError(`parity gaps: acceptedSlowdowns holds at most ${MAX_ACCEPTED_SLOWDOWNS} entries; remove the ones whose change has merged`);
  const seen = new Set<string>();
  return (value as unknown[]).map((item, index): AcceptedSlowdown => {
    const path = `acceptedSlowdowns[${index}]`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new ReportSchemaError(`parity gaps: ${path} must be an object`);
    const entry = item as Record<string, unknown>;
    for (const field of Object.keys(entry)) {
      if (!ACCEPTED_FIELDS.has(field)) throw new ReportSchemaError(`parity gaps: ${path}.${field} is not a field of an acknowledged slowdown`);
    }
    if (typeof entry.id !== 'string' || !ROW_ID_PATTERN.test(entry.id)) throw new ReportSchemaError(`parity gaps: ${path}.id must be <family>/<case>/<metric>`);
    if (!isSpeedRowId(entry.id)) throw new ReportSchemaError(`parity gaps: ${path}.id ${entry.id} is not a speed row: only a speed row is judged against the base`);
    if (seen.has(entry.id)) throw new ReportSchemaError(`parity gaps: ${entry.id} is listed twice in acceptedSlowdowns`);
    seen.add(entry.id);
    if (gapIds.has(entry.id)) throw new ReportSchemaError(`parity gaps: ${entry.id} is both a known gap and an acknowledged slowdown; a gap is a row below the reference, an acknowledged slowdown stays at it`);
    const policy = policyEntry(entry, path, known);
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '' || /[\r\n]/.test(entry.reason)) throw new ReportSchemaError(`parity gaps: ${path}.reason must be a one-line string`);
    return { id: entry.id, entry: policy, reason: entry.reason };
  });
}

/**
 * The form of a gaps file. With `known` (the heading numbers of docs/policy-decisions.md) every entry must name a policy
 * entry that exists; `readGaps` always passes it, so a file loaded from disk is never judged against a missing record.
 */
export function validateGaps(value: unknown, known?: ReadonlySet<number>): GapFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ReportSchemaError('parity gaps: must be an object');
  const obj = value as Record<string, unknown>;
  if (obj.schemaVersion !== PARITY_SCHEMA_VERSION) throw new ReportSchemaError(`parity gaps: schemaVersion must be ${PARITY_SCHEMA_VERSION}`);
  if (!Array.isArray(obj.gaps)) throw new ReportSchemaError('parity gaps: gaps must be an array');
  if (obj.gaps.length > MAX_GAP_ENTRIES) throw new ReportSchemaError(`parity gaps: at most ${MAX_GAP_ENTRIES} entries`);
  const seen = new Set<string>();
  const gaps = (obj.gaps as unknown[]).map((item, index): GapEntry => {
    const path = `gaps[${index}]`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new ReportSchemaError(`parity gaps: ${path} must be an object`);
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !ROW_ID_PATTERN.test(entry.id)) throw new ReportSchemaError(`parity gaps: ${path}.id must be <family>/<case>/<metric>`);
    if (seen.has(entry.id)) throw new ReportSchemaError(`parity gaps: ${entry.id} is listed twice`);
    seen.add(entry.id);
    const policy = policyEntry(entry, path, known);
    const ratio = entry.ratio;
    if (isSpeedRowId(entry.id)) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) throw new ReportSchemaError(`parity gaps: ${path}.ratio must be a positive speed ratio for the speed row ${entry.id}`);
    } else if (ratio !== null) {
      throw new ReportSchemaError(`parity gaps: ${path}.ratio must be null for the quality row ${entry.id}; a quality gap is judged by its recorded value`);
    }
    if (typeof entry.note !== 'string' || entry.note === '') throw new ReportSchemaError(`parity gaps: ${path}.note must be a non-empty string`);
    const parsed: GapEntry = { id: entry.id, entry: policy, ratio: ratio as number | null, note: entry.note, ...validateRecord(entry, path, isSpeedRowId(entry.id)) };
    if (entry.history !== undefined) {
      if (!isSpeedRowId(entry.id)) throw new ReportSchemaError(`parity gaps: ${path}.history is only for speed rows, and ${entry.id} is a quality row`);
      parsed.history = validateHistory(entry.history, `${path}.history`);
    }
    return parsed;
  });
  if (obj.acceptedSlowdowns === undefined) return { schemaVersion: PARITY_SCHEMA_VERSION, gaps };
  return { schemaVersion: PARITY_SCHEMA_VERSION, gaps, acceptedSlowdowns: validateAcceptedSlowdowns(obj.acceptedSlowdowns, seen, known) };
}

export function readGaps(file: string): GapFile {
  const size = fs.statSync(file).size;
  if (size > MAX_JSON_BYTES) throw new ReportSchemaError(`parity gaps ${file} is ${size} bytes, over the ${MAX_JSON_BYTES} byte limit`);
  return validateGaps(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown, policyEntryNumbers());
}

export function gapIndex(file: GapFile): ReadonlyMap<string, GapEntry> {
  return new Map(file.gaps.map((gap) => [gap.id, gap] as const));
}

/** Whether `file` holds this acknowledgement: the same row, recorded by the same policy entry. Rewording the reason does not make an entry new. */
export function holdsAcceptedSlowdown(file: GapFile, entry: AcceptedSlowdown): boolean {
  return (file.acceptedSlowdowns ?? []).some((other) => other.id === entry.id && other.entry === entry.entry);
}

/** How an acknowledgement reads in a message. */
export const describeAcceptedSlowdown = (entry: AcceptedSlowdown): string => `entry ${entry.entry}: ${entry.reason}`;

/** How a gap reads in a message: the policy entry that records it, or the fact that none does. */
export function describeGap(gap: GapEntry | undefined): string {
  if (!gap) return 'not a known gap: bring it to parity, or write a policy entry for the gap and list the row in bench/parity-gaps.json';
  return `known gap, entry ${gap.entry}: ${gap.note}`;
}
