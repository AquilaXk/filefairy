import { CONFIG_SCHEMA, ConfigRuleError, parseKind } from '../config/schema';
import type { MultipartUploadComplete } from '../types';
import { classifyStorageKey, isUploadKey } from './key-namespace';

/**
 * Delete-on-delivery retention of conversion results (docs/policy-decisions.md, "Results are deleted
 * after delivery"). A result lives until `deleteAt`:
 *
 * - until RESULT_UNDELIVERED_TTL_SECONDS after it is stored, when nobody downloads it completely;
 * - until RESULT_DELIVERED_GRACE_SECONDS after the first complete delivery, which is one response that sent
 *   the whole body or ranges that together cover every byte. A download that stops early is no delivery.
 *
 * This module is the pure part: the policy, the byte-range bookkeeping and the state transitions of one
 * record. The stores that keep the records and the sweep that deletes the objects are in retention-ledger.ts
 * and retention-service.ts.
 */

export const UNDELIVERED_TTL_VARIABLE = 'RESULT_UNDELIVERED_TTL_SECONDS';
export const DELIVERED_GRACE_VARIABLE = 'RESULT_DELIVERED_GRACE_SECONDS';

const MS_PER_SECOND = 1000;
/** How long the record of a deleted result is kept so that its download can answer 410 instead of 404. */
export const GONE_RECORD_MS = 24 * 60 * 60 * 1000;
/**
 * Most disjoint byte ranges a record remembers. A client that fetches a file in more pieces than this and out
 * of order is never counted as having received it completely, so the file simply expires after the undelivered
 * time instead.
 */
export const MAX_RECEIVED_RANGES = 32;

export interface RetentionPolicy {
  readonly undeliveredTtlMs: number;
  readonly deliveredGraceMs: number;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The integer setting `name` of `env`, or its schema default when unset. A malformed value is a RangeError naming the variable and its rule. */
export function readIntegerSetting(env: Env, name: string): number {
  const spec = CONFIG_SCHEMA.find((candidate) => candidate.name === name);
  if (!spec || spec.kind.type !== 'integer' || typeof spec.default !== 'number') {
    throw new Error(`${name} is not an integer setting with a default in the configuration schema`);
  }
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return spec.default;
  try {
    return parseKind(spec.kind, raw, { production: false }) as number;
  } catch (error) {
    if (error instanceof ConfigRuleError) throw new RangeError(`${name} ${error.rule}`);
    throw error;
  }
}

/** The retention settings of `env`. A set value that is malformed is an error and never falls back to a default. */
export function resolveRetentionPolicy(env: Env = process.env): RetentionPolicy {
  return {
    undeliveredTtlMs: readIntegerSetting(env, UNDELIVERED_TTL_VARIABLE) * MS_PER_SECOND,
    deliveredGraceMs: readIntegerSetting(env, DELIVERED_GRACE_VARIABLE) * MS_PER_SECOND,
  };
}

/** Inclusive byte offsets, `[first, last]`. */
export type ByteInterval = readonly [first: number, last: number];

export interface RetentionRecord {
  key: string;
  size?: number;
  createdAt: number;
  /** When the sweep deletes the object. */
  deleteAt: number;
  /** Byte ranges that were sent completely, sorted and not touching each other. */
  received: ByteInterval[];
  deliveredAt?: number;
  /** When bytes of the result were last sent, also when they were too many separate pieces to remember. */
  lastServedAt?: number;
  goneAt?: number;
  /** Set when the result was deleted before its time because the disk ran full. */
  goneReason?: 'capacity';
  /** The jobs that read this file as their input, each with the time its hold ends unless the job ends first. */
  holds?: Record<string, number>;
  /** A sweep could not delete the object; the next attempt waits until then, so the key does not block the others. */
  retryAt?: number;
  /** What the record is of, set when it is created; a record written before the field existed is read by its key (`recordKind`). */
  kind?: RecordKind;
  /** What the completion of an upload answered; only on a record of kind `completion`. */
  completion?: UploadCompletion;
}

/**
 * The first answer of the completion of an upload, the owner its session recorded and a digest of the part list it was
 * completed from, kept to answer a repeat: only a repeat that lists the same parts is answered with it.
 */
export interface UploadCompletion {
  ownerUserId: string;
  partsDigest: string;
  result: MultipartUploadComplete;
}

/**
 * What a record is of. A result follows the retention rule. An upload (ownerless, in `uploads/`) is kept for the jobs that
 * read it. An account's upload, under the account's own key, is kept for its jobs too, and is not a result: its owner may
 * still get a signed link to it, a download does not deliver it, and it is not deleted for space. A completion is the
 * receipt of a completed upload, not a file (`newCompletionRecord`).
 */
export type RecordKind = 'result' | 'upload' | 'account-upload' | 'completion' | 'signed-url-cache';

export type RetentionReason = 'delivered' | 'expired' | 'capacity';

/** How long a sweep waits before it tries again to delete an object whose deletion failed. */
export const FAILED_DELETE_RETRY_MS = 5 * 60 * 1000;
/**
 * Longest a job keeps its input result from deletion when its end is never reported, measured from when it was
 * submitted. A day covers a job that waits in a long queue and then runs to its tier's deadline.
 */
export const JOB_INPUT_HOLD_MAX_MS = 24 * 60 * 60 * 1000;
/** Most jobs that hold one result at once; one more is refused like a missing input. */
export const MAX_HOLDS = 32;

/** Whether `key` is a file that jobs hold as their input while they run: the retained results and the uploads. */
export function isHoldableKey(key: string): boolean {
  return isUploadKey(key) || isRetainedKey(key);
}

/** Whether results under `key` follow the retention rule: job results and a user's synchronous outputs. */
export function isRetainedKey(key: string): boolean {
  const { namespace } = classifyStorageKey(key);
  return namespace === 'job-result' || namespace === 'user-conversion';
}

/** What an earlier build marked a record of an account's upload with, before records had a kind. */
type LegacyMarkedRecord = RetentionRecord & { accountUpload?: boolean };

/** What `record` is of: its kind, or for a record written before kinds existed, its legacy mark or what its key says. */
export function recordKind(record: RetentionRecord): RecordKind {
  if (record.kind) return record.kind;
  if ((record as LegacyMarkedRecord).accountUpload === true) return 'account-upload';
  return isUploadKey(record.key) ? 'upload' : 'result';
}

/** Whether `record` is of an upload, ownerless or an account's, not of a result. */
export function isUploadRecord(record: RetentionRecord): boolean {
  return recordKind(record) !== 'result';
}

/** Whether `record` is of a result the retention rule tracks. */
export function isResultRecord(record: RetentionRecord): boolean {
  return recordKind(record) === 'result' && isRetainedKey(record.key);
}

export function newRecord(key: string, now: number, policy: RetentionPolicy): RetentionRecord {
  return { key, createdAt: now, deleteAt: now + policy.undeliveredTtlMs, received: [], kind: 'result' };
}

/** A cached signed URL response output kept until its cache TTL elapses. */
export function newSignedUrlCacheRecord(key: string, now: number, ttlMs: number): RetentionRecord {
  return { key, createdAt: now, deleteAt: now + Math.max(0, ttlMs), received: [], kind: 'signed-url-cache' };
}

/** `intervals` with `[first, last]` added; ranges that overlap or touch become one. Undefined when it would exceed MAX_RECEIVED_RANGES. */
export function addInterval(intervals: readonly ByteInterval[], first: number, last: number): ByteInterval[] | undefined {
  const merged: ByteInterval[] = [];
  let start = first;
  let end = last;
  for (const [a, b] of intervals) {
    if (b + 1 < start) {
      merged.push([a, b]);
    } else if (a > end + 1) {
      merged.push([start, end]);
      start = a;
      end = b;
    } else {
      start = Math.min(start, a);
      end = Math.max(end, b);
    }
  }
  merged.push([start, end]);
  return merged.length > MAX_RECEIVED_RANGES ? undefined : merged;
}

export function coversWholeObject(intervals: readonly ByteInterval[], size: number): boolean {
  if (size === 0) return true;
  return intervals.length === 1 && intervals[0][0] === 0 && intervals[0][1] >= size - 1;
}

/**
 * The record after a response sent bytes `[first, last]` of an object of `size` bytes completely. The first
 * time the sent ranges cover the whole object it is delivered, and the object is deleted after the grace period
 * unless the undelivered time ends sooner.
 */
export function recordServedRange(
  record: RetentionRecord,
  range: { first: number; last: number; size: number },
  now: number,
  policy: RetentionPolicy
): RetentionRecord {
  if (record.goneAt !== undefined || record.deliveredAt !== undefined) return record;
  const received = addInterval(record.received, range.first, range.last);
  if (!received) return { ...record, lastServedAt: now };
  const next: RetentionRecord = { ...record, size: range.size, received, lastServedAt: now };
  if (coversWholeObject(received, range.size)) {
    next.deliveredAt = now;
    next.deleteAt = Math.min(record.deleteAt, now + policy.deliveredGraceMs);
  }
  return next;
}

export function markGone(record: RetentionRecord, now: number, reason?: 'capacity'): RetentionRecord {
  if (record.goneAt !== undefined) return record;
  return reason === undefined ? { ...record, goneAt: now } : { ...record, goneAt: now, goneReason: reason };
}

/** The holds of `record` that have not ended by `now`. */
function activeHolds(record: RetentionRecord, now: number): Record<string, number> {
  return Object.fromEntries(Object.entries(record.holds ?? {}).filter(([, until]) => until > now));
}

/** When the object of `record` may go: at `deleteAt`, or later while a job holds it. */
export function keptUntil(record: RetentionRecord): number {
  return Math.max(record.deleteAt, ...Object.values(record.holds ?? {}));
}

/** Whether a queued or running job reads the result of `record` as its input at `now`. */
export function isHeld(record: RetentionRecord, now: number): boolean {
  return Object.keys(activeHolds(record, now)).length > 0;
}

/**
 * The record while the job `holder` reads the result as its input: it is neither swept nor deleted for space until
 * the job ends or JOB_INPUT_HOLD_MAX_MS has passed. An upload is held for no longer than JOB_INPUT_HOLD_MAX_MS after
 * it was first read, whoever reads it later. Undefined when the result is deleted already, or when MAX_HOLDS other
 * jobs hold it.
 */
export function holdRecord(record: RetentionRecord, holder: string, now: number): RetentionRecord | undefined {
  if (isDeleted(record, now)) return undefined;
  const holds = activeHolds(record, now);
  if (!(holder in holds) && Object.keys(holds).length >= MAX_HOLDS) return undefined;
  const until = now + JOB_INPUT_HOLD_MAX_MS;
  return { ...record, holds: { ...holds, [holder]: isUploadRecord(record) ? Math.min(until, record.createdAt + JOB_INPUT_HOLD_MAX_MS) : until } };
}

/** The record once the job `holder` ended; undefined when it held nothing. */
export function releaseHold(record: RetentionRecord, holder: string): RetentionRecord | undefined {
  if (!record.holds || !(holder in record.holds)) return undefined;
  const holds = { ...record.holds };
  delete holds[holder];
  return { ...record, holds };
}

/**
 * The record of an upload that is read as an input for the first time. Only the holds on it keep it, up to
 * JOB_INPUT_HOLD_MAX_MS, which is as long as an upload lives anyway: a job whose end is never reported cannot keep it longer.
 */
export function newUploadRecord(key: string, now: number): RetentionRecord {
  return { key, createdAt: now, deleteAt: now + JOB_INPUT_HOLD_MAX_MS, received: [], kind: 'upload' };
}

/**
 * The record of a file an account just uploaded in parts: kept for the jobs that read it for as long as an upload lives
 * (JOB_INPUT_HOLD_MAX_MS), which is the lifetime the store gives the completed object.
 */
export function newAccountUploadRecord(key: string, now: number): RetentionRecord {
  return { key, createdAt: now, deleteAt: now + JOB_INPUT_HOLD_MAX_MS, received: [], kind: 'account-upload' };
}

/**
 * The record of an upload that was just completed and that no job reads yet. Nobody converting it within the
 * undelivered time of a result means it is abandoned, so it is deleted then, as a result nobody downloads is.
 */
export function newUnclaimedUploadRecord(key: string, now: number, policy: RetentionPolicy): RetentionRecord {
  return { key, createdAt: now, deleteAt: now + policy.undeliveredTtlMs, received: [], kind: 'upload' };
}

/**
 * The receipt of an upload completion, under `key`, which names no object. No sweep deletes anything for it: it is
 * created already ended (`goneAt`), so it is never due and the ledger forgets it after GONE_RECORD_MS, the time an
 * idempotent answer is kept.
 */
export function newCompletionRecord(key: string, now: number, completion: UploadCompletion): RetentionRecord {
  return { key, createdAt: now, deleteAt: now, goneAt: now, received: [], kind: 'completion', completion };
}

/**
 * The record of an upload once the job `holder` that read it ended. When no other job holds it, it is deleted after
 * the grace period of a delivered result, counted from this end and not later than JOB_INPUT_HOLD_MAX_MS after the
 * upload was first read, so that a client that asks for another format a moment later still finds it, however
 * often it does. Undefined when the job held nothing.
 */
export function endUploadUse(record: RetentionRecord, holder: string, now: number, policy: RetentionPolicy): RetentionRecord | undefined {
  const released = releaseHold(record, holder);
  if (!released || isHeld(released, now)) return released;
  return { ...released, deleteAt: Math.min(released.createdAt + JOB_INPUT_HOLD_MAX_MS, now + policy.deliveredGraceMs) };
}

/** The record after the deletion of its object failed: it is live again and the sweep tries again after FAILED_DELETE_RETRY_MS. */
export function reopenAfterFailedDelete(record: RetentionRecord, now: number): RetentionRecord {
  const reopened: RetentionRecord = { ...record, retryAt: now + FAILED_DELETE_RETRY_MS };
  delete reopened.goneAt;
  delete reopened.goneReason;
  return reopened;
}

/** When the sweep picks the record up: at `keptUntil`, or later after a failed deletion. */
export function sweepAt(record: RetentionRecord): number {
  return Math.max(keptUntil(record), record.retryAt ?? 0);
}

/** Whether the sweep deletes the object of `record` at `now`. */
export function isSweepDue(record: RetentionRecord, now: number): boolean {
  return record.goneAt === undefined && sweepAt(record) <= now;
}

/** Whether the object of `record` must no longer be served at `now`. */
export function isDeleted(record: RetentionRecord, now: number): boolean {
  return record.goneAt !== undefined || keptUntil(record) <= now;
}

export function reasonOf(record: RetentionRecord): RetentionReason {
  if (record.goneReason !== undefined) return record.goneReason;
  return record.deliveredAt === undefined ? 'expired' : 'delivered';
}
