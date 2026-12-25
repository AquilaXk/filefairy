import crypto from 'node:crypto';
import { isAnonymousUserId, isUnattributedAnonymous } from '../auth/anonymous-identity';
import { formatBytes } from '../format-bytes';
import { PLAN_CONCURRENCY, PLAN_PHRASE, maxFileBytes, planOfCaller, type Plan, type PlanCaller } from '../plan-limits';
import { getUtcDateKey } from './key-store';
import { redisKeyStore } from './redis-key-store';
import { MemoryBudgetStore, RedisBudgetStore, type BudgetStore } from './upload-budget-store';
import { createLogger } from '../logger';

const log = createLogger('api-keys/anonymous-upload-budget');

/**
 * What a caller may bring onto the server (docs/policy-decisions.md, entries 15, 137 and 296). An anonymous address bucket
 * has at most ANONYMOUS_OPEN_UPLOADS_MAX upload sessions open at once, and ANONYMOUS_DAILY_UPLOAD_BYTES each UTC day for its
 * uploads in parts and link imports together. An account has `dailyBudgetBytes` of its plan each day for link imports, and
 * for its uploads at most `openUploadsMax` sessions open at once that declare `openUploadBytesMax` bytes between them: the
 * disk of every session that did not end, whatever the account does with it later. The declared size of an upload is
 * reserved when the session opens, returned when it is aborted or its session expires, and kept when it completes (an
 * account's is kept in no day: its session only stops counting). A link import starts only while its day has bytes left, and
 * the bytes it receives are charged as they arrive, in batches of at most LINK_IMPORT_METER_BATCH_BYTES, so it stops once the
 * day passes its budget.
 *
 * The state of a bucket is one record changed by the pure functions below and written whole by its store
 * (upload-budget-store.ts): in Redis beside the quota counters, or in this process when the quota store has no Redis.
 */

/** Files at the plan's file size limit a caller may bring in each day: two, the size entry 137 gave the anonymous budget. */
const DAILY_FILES_AT_PLAN_LIMIT = 2;

/** The bytes a caller of `plan` may bring in each UTC day: two files at the plan's limit (2 GiB free, 4 GiB Basic, 10 GiB Pro, 20 GiB Enterprise). */
export function dailyBudgetBytes(plan: Plan): number {
  return DAILY_FILES_AT_PLAN_LIMIT * maxFileBytes(plan);
}

export const ANONYMOUS_OPEN_UPLOADS_MAX = 2;

/**
 * The most upload sessions an account holds open at once: its conversions in flight (entries 16 and 285: 5 on the free plan, 25
 * on the paid one), since an upload opens only while a job could start for it (entry 137).
 */
export function openUploadsMax(plan: Plan): number {
  return plan === 'anonymous' ? ANONYMOUS_OPEN_UPLOADS_MAX : PLAN_CONCURRENCY[plan];
}

/** The most bytes the open sessions of an account declare between them: two files at the limit of its plan (2 GiB free, 20 GiB paid), the figure entry 137 gave the daily budget. */
export function openUploadBytesMax(plan: Plan): number {
  return dailyBudgetBytes(plan);
}
export const ANONYMOUS_DAILY_UPLOAD_BYTES = dailyBudgetBytes('anonymous');
/** An open session that received no part for this long stops counting as open; its bytes stay reserved until it expires. */
export const OPEN_UPLOAD_IDLE_MS = 60 * 60 * 1000;
/**
 * The most bytes a link import receives before it charges them to its day, and so the most one running import can take its
 * day past the budget before it stops. The rule is rclone's `--max-transfer` accounting (MIT, commit f0cb5dd6): a transfer
 * is admitted while the running total is under the limit (`fs/operations/copy.go` lines 118 to 135), and one in flight stops
 * once the total passes it (`fs/accounting/accounting.go` lines 248 to 281). rclone keeps its total in memory and checks it
 * on every 1 MiB read; this total is a record in a shared store written by compare-and-set, so it is written once per batch.
 */
export const LINK_IMPORT_METER_BATCH_BYTES = 4 * 1024 * 1024;
/**
 * How long past its deadline the record keeps what one link import has charged. A charge writes the import's running total
 * under its id, so a write that landed but lost its reply, written again, adds only what is new (an idempotency key, as a
 * retried request with the same key has one effect, and its result is kept after the request ended). The entry is kept
 * until the import's deadline plus this time, which outlasts the last charge of an import its deadline cut off, written once
 * it stopped reading.
 */
export const LINK_IMPORT_CHARGE_GRACE_MS = 5 * 60 * 1000;

const RESERVATION_ID_BYTES = 12;

interface OpenUpload {
  bytes: number;
  /** The UTC day the bytes were charged to; they are returned only to that day. Absent for a session whose bytes no day is charged. */
  day?: string;
  idleUntil: number;
  expiresAt: number;
  uploadId?: string;
}

/** What one link import has charged in all, and until when the record keeps it. */
interface ChargedImport {
  bytes: number;
  keptUntil: number;
}

export interface UploadBudgetRecord {
  day: string;
  bytes: number;
  open: Record<string, OpenUpload>;
  /** The link imports of the last hours, by import id (`LINK_IMPORT_CHARGE_GRACE_MS`). */
  imports?: Record<string, ChargedImport>;
}

/**
 * Why the byte budget refuses: too many uploads open at once, the bytes of the day used already by what was received and what
 * open uploads reserved (an anonymous bucket), or the bytes the open uploads declare between them (an account). A link import is
 * refused only for `daily-bytes`.
 */
export type UploadRefusal = 'open-uploads' | 'daily-bytes' | 'open-bytes';

interface BudgetPolicy {
  maxOpenUploads: number;
  idleMs: number;
  /** The bytes of a day the uploads and imports of the bucket may total; absent when an upload is charged to no day. */
  dailyBytes?: number;
  /** The most bytes the open uploads declare between them; absent when only the day bounds them. */
  openBytes?: number;
}

const POLICY: BudgetPolicy = {
  maxOpenUploads: ANONYMOUS_OPEN_UPLOADS_MAX,
  dailyBytes: ANONYMOUS_DAILY_UPLOAD_BYTES,
  idleMs: OPEN_UPLOAD_IDLE_MS,
};

/** The policy of a bucket of `plan`: an account's uploads are bound by what is open at once, an anonymous bucket's by its day. */
function policyOf(plan: Plan | undefined): BudgetPolicy {
  if (plan === undefined || plan === 'anonymous') return POLICY;
  return { maxOpenUploads: openUploadsMax(plan), openBytes: openUploadBytesMax(plan), idleMs: OPEN_UPLOAD_IDLE_MS };
}

function emptyRecord(day: string): UploadBudgetRecord {
  return { day, bytes: 0, open: {} };
}

/** The record without the bytes of `id`, returned to the day when they were charged to it. */
function withoutUpload(record: UploadBudgetRecord, id: string, refund: boolean): UploadBudgetRecord {
  const entry = record.open[id];
  if (!entry) return record;
  const open = { ...record.open };
  delete open[id];
  const returned = refund && entry.day !== undefined && entry.day === record.day ? entry.bytes : 0;
  return { ...record, bytes: Math.max(0, record.bytes - returned), open };
}

/** The running imports of `imports` the record still keeps at `now`. */
function keptImports(imports: Record<string, ChargedImport> | undefined, now: number): Record<string, ChargedImport> | undefined {
  if (!imports) return undefined;
  return Object.fromEntries(Object.entries(imports).filter(([, entry]) => entry.keptUntil > now));
}

/**
 * The record on `day` at `now`: a new day starts at zero bytes, sessions past their expiry return their bytes, and running
 * imports are carried over, so a charge after midnight adds to the new day only what the import received since its last one.
 */
function currentRecord(record: UploadBudgetRecord | undefined, day: string, now: number): UploadBudgetRecord {
  let current: UploadBudgetRecord = record && record.day === day ? record : { ...emptyRecord(day), open: record?.open ?? {} };
  const imports = keptImports(record?.imports, now);
  current = imports ? { ...current, imports } : current;
  for (const [id, entry] of Object.entries(current.open)) {
    if (entry.expiresAt <= now) current = withoutUpload(current, id, true);
  }
  return current;
}

/** The sessions of `record` that count as open at `now`: those that received a part within the idle time. */
function openCount(record: UploadBudgetRecord, now: number): number {
  return Object.values(record.open).filter((entry) => entry.idleUntil > now).length;
}

/** The bytes the sessions of `record` declare between them. */
function openBytes(record: UploadBudgetRecord): number {
  return Object.values(record.open).reduce((total, entry) => total + entry.bytes, 0);
}

/** Reserves `bytes` for a new session `id`, or names the bound it would pass. */
export function reserveUpload(
  record: UploadBudgetRecord | undefined,
  request: { id: string; bytes: number; day: string; now: number; expiresAt: number },
  policy: BudgetPolicy = POLICY
): { record: UploadBudgetRecord } | { refusal: UploadRefusal } {
  const current = currentRecord(record, request.day, request.now);
  if (openCount(current, request.now) >= policy.maxOpenUploads) return { refusal: 'open-uploads' };
  const chargedToDay = policy.dailyBytes !== undefined;
  if (policy.dailyBytes !== undefined && current.bytes + request.bytes > policy.dailyBytes) return { refusal: 'daily-bytes' };
  if (policy.openBytes !== undefined && openBytes(current) + request.bytes > policy.openBytes) return { refusal: 'open-bytes' };
  const entry: OpenUpload = {
    bytes: request.bytes,
    day: chargedToDay ? request.day : undefined,
    idleUntil: Math.min(request.now + policy.idleMs, request.expiresAt),
    expiresAt: request.expiresAt,
  };
  return { record: { ...current, bytes: current.bytes + (chargedToDay ? request.bytes : 0), open: { ...current.open, [request.id]: entry } } };
}

/**
 * The record after a part of session `id` arrived at `now`: it counts as open again for the idle time. A session that
 * went idle is opened again only while fewer than the most open sessions are open, else the part is refused.
 */
export function resumeUpload(
  record: UploadBudgetRecord,
  id: string,
  now: number,
  policy: BudgetPolicy = POLICY
): { record: UploadBudgetRecord } | { refusal: UploadRefusal } {
  const entry = record.open[id];
  if (!entry) return { record };
  if (entry.idleUntil <= now && openCount(record, now) >= policy.maxOpenUploads) return { refusal: 'open-uploads' };
  return { record: { ...record, open: { ...record.open, [id]: { ...entry, idleUntil: Math.min(now + policy.idleMs, entry.expiresAt) } } } };
}

/** The record once session `id` ended: completed (its bytes stay charged) or aborted (they are returned). */
export function closeUpload(record: UploadBudgetRecord, id: string, outcome: 'completed' | 'aborted'): UploadBudgetRecord {
  return withoutUpload(record, id, outcome === 'aborted');
}

const memoryStore = new MemoryBudgetStore();

function activeStore(): BudgetStore {
  const redis = redisKeyStore.getRedisClient();
  return redis ? new RedisBudgetStore(redis, redisKeyStore.getPrefix()) : memoryStore;
}

/**
 * Whether uploads of an anonymous `callerUserId` are metered: when it is attributed to an address. The shared identity of
 * unattributed callers is refused uploads and link imports before it gets here. An account's uploads are metered in a bucket
 * of their own, apart from its link imports, which `withLinkImportMeter` meters.
 */
function isMetered(callerUserId: string): boolean {
  return isAnonymousUserId(callerUserId) && !isUnattributedAnonymous(callerUserId);
}

/** Where the open uploads of an account are recorded: apart from the day of its link imports, which they do not charge. */
function accountUploadBucket(userId: string): string {
  return `uploads:${userId}`;
}

/** A reservation taken before the session exists; `bind` names the session it holds, `release` gives it up. */
export interface UploadReservation {
  bind(uploadId: string, expiresAt: number): Promise<void>;
  release(): Promise<void>;
}

const UNMETERED: UploadReservation = { bind: async () => undefined, release: async () => undefined };

/**
 * Reserves the declared `bytes` of a new session of `callerUserId`, or names the bound it would pass. The entry counts
 * until `provisionalExpiresAt` until the session is bound with its own expiry.
 */
export async function reserveAnonymousUpload(
  callerUserId: string,
  bytes: number,
  provisionalExpiresAt: number
): Promise<{ reservation: UploadReservation } | { refusal: UploadRefusal }> {
  if (!isMetered(callerUserId)) return { reservation: UNMETERED };
  return reserveIn(callerUserId, 'anonymous', bytes, provisionalExpiresAt);
}

/** Reserves the declared `bytes` of a new session of `caller`, whether it is an account or an anonymous visitor. */
export function reserveUploadBudget(
  caller: PlanCaller & { id: string },
  bytes: number,
  provisionalExpiresAt: number
): Promise<{ reservation: UploadReservation } | { refusal: UploadRefusal }> {
  const plan = planOfCaller(caller);
  return plan === 'anonymous' ? reserveAnonymousUpload(caller.id, bytes, provisionalExpiresAt) : reserveIn(accountUploadBucket(caller.id), plan, bytes, provisionalExpiresAt);
}

async function reserveIn(
  bucket: string,
  plan: Plan,
  bytes: number,
  provisionalExpiresAt: number
): Promise<{ reservation: UploadReservation } | { refusal: UploadRefusal }> {
  const store = activeStore();
  const policy = policyOf(plan);
  const id = crypto.randomBytes(RESERVATION_ID_BYTES).toString('hex');
  let refusal: UploadRefusal | undefined;
  await store.update(bucket, (current) => {
    const now = Date.now();
    const result = reserveUpload(current, { id, bytes, day: getUtcDateKey(), now, expiresAt: provisionalExpiresAt }, policy);
    if ('refusal' in result) {
      refusal = result.refusal;
      return undefined;
    }
    refusal = undefined;
    return result.record;
  });
  if (refusal) return { refusal };
  let boundUploadId: string | undefined;
  return {
    reservation: {
      bind: async (uploadId, expiresAt) => {
        boundUploadId = uploadId;
        await store.update(bucket, (current) => {
          const entry = current?.open[id];
          return entry && current ? { ...current, open: { ...current.open, [id]: { ...entry, uploadId, expiresAt, idleUntil: Math.min(entry.idleUntil, expiresAt) } } } : undefined;
        });
        await store.link(uploadId, { bucket, reservation: id, plan }, expiresAt);
      },
      release: async () => {
        await store.update(bucket, (current) => current && closeUpload(current, id, 'aborted'));
        if (boundUploadId) await store.unlink?.(boundUploadId, bucket);
      },
    },
  };
}

/** Applies `change` to the reservation of the session `uploadId`; undefined from `change` writes nothing. */
async function changeReservation(
  uploadId: string,
  change: (record: UploadBudgetRecord, id: string, plan: Plan) => UploadBudgetRecord | undefined
): Promise<void> {
  const store = activeStore();
  const ref = await store.lookup(uploadId);
  if (!ref) return;
  await store.update(ref.bucket, (current) => current && change(current, ref.reservation, ref.plan ?? 'anonymous'));
}

/**
 * Notes that a part of the session `uploadId` is arriving, which keeps it counted as open, or names the bound that
 * refuses it: an idle session past the most open ones. A session that is not metered is left alone.
 */
export async function resumeUploadReservation(uploadId: string): Promise<UploadRefusal | undefined> {
  let refusal: UploadRefusal | undefined;
  await changeReservation(uploadId, (record, id, plan) => {
    const resumed = resumeUpload(record, id, Date.now(), policyOf(plan));
    refusal = 'refusal' in resumed ? resumed.refusal : undefined;
    return 'refusal' in resumed ? undefined : resumed.record;
  });
  return refusal;
}

/**
 * The record on `day` at `now` once the link import `importId` has charged `totalBytes` in all: only what it did not charge
 * before is added, so the same charge written twice adds nothing, the last one included. The entry is kept until `keptUntil`.
 */
export function chargeImport(
  record: UploadBudgetRecord | undefined,
  charge: { importId: string; totalBytes: number; day: string; now: number; keptUntil: number }
): UploadBudgetRecord {
  const current = currentRecord(record, charge.day, charge.now);
  const charged = current.imports?.[charge.importId];
  const added = Math.max(0, charge.totalBytes - (charged?.bytes ?? 0));
  const entry: ChargedImport = { bytes: Math.max(charge.totalBytes, charged?.bytes ?? 0), keptUntil: charge.keptUntil };
  return { ...current, bytes: current.bytes + added, imports: { ...current.imports, [charge.importId]: entry } };
}

/** A header value that is a length: decimal digits only, as RFC 9110 writes `Content-Length`, and a safe integer. */
const CONTENT_LENGTH = /^\d+$/;

/**
 * The length of the body a response declares, or undefined when it declares none the bytes read can be compared with. A
 * `Content-Length` counts the bytes as sent, so a body sent with a `Content-Encoding` other than `identity` declares its
 * compressed length, while the reader receives it decoded.
 */
export function declaredBodyBytes(headers: { get(name: string): string | null }): number | undefined {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return undefined;
  const header = headers.get('content-length')?.trim();
  if (!header || !CONTENT_LENGTH.test(header)) return undefined;
  const length = Number(header);
  return Number.isSafeInteger(length) ? length : undefined;
}

/** Why a declared length is refused before a byte is read: past the import's read limit, or past what its day has left. */
export type DeclaredOverflow = { kind: 'too-large' } | { kind: 'larger-than-left'; leftBytes: number };

/** The refusal of a body that declares `declaredBytes`, by the read limit first and then by the day; undefined when it fits. */
export function declaredOverflow(declaredBytes: number | undefined, limits: { limitBytes: number; leftBytes: number }): DeclaredOverflow | undefined {
  if (declaredBytes === undefined) return undefined;
  if (declaredBytes > limits.limitBytes) return { kind: 'too-large' };
  if (declaredBytes > limits.leftBytes) return { kind: 'larger-than-left', leftBytes: limits.leftBytes };
  return undefined;
}

/**
 * What a link import may do after its bytes so far: go on, stop because the body passed the import's read limit, or stop because
 * its day passed its budget. The read limit is checked first, as `declaredOverflow` checks a declared length.
 */
export type MeterVerdict = 'ok' | 'too-large' | 'day-reached';

/** The bytes a link import running under its day's budget received, charged to the day as they arrive. */
export interface LinkImportMeter {
  /** What the owner's day had left when the import started. */
  readonly leftBytes: number;
  /** The bytes received so far, charged or not. */
  readonly receivedBytes: number;
  /** The refusal of a body that declares `declaredBytes`, by the import's read limit and then by `leftBytes`, before a byte is read. */
  declared(declaredBytes: number | undefined): DeclaredOverflow | undefined;
  /** Counts `bytes` just received, and charges the running total once LINK_IMPORT_METER_BATCH_BYTES are not charged yet. */
  count(bytes: number): Promise<MeterVerdict>;
  /** Charges the running total, as the import's last charge: what the body passed once it was read whole. */
  charge(): Promise<MeterVerdict>;
}

/** A link import: whose day it charges, on which plan, the most bytes it reads, and the most time it may run. */
export interface LinkImportRequest {
  owner: string;
  plan: Plan;
  limitBytes: number;
  deadlineMs: number;
}

/** The meter as `withLinkImportMeter` holds it: also the bytes received and not known to be charged. */
interface HeldMeter extends LinkImportMeter {
  readonly unchargedBytes: number;
}

/**
 * The meter of the link import `request`, whose owner's day had `leftBytes` left, charging `store` under a new import id.
 * Each charge writes the running total, so a charge that failed is made good by the next one. After the last charge, a
 * charge with nothing new answers the verdict it had without writing again. An import that received nothing and never
 * wrote has nothing to charge and no entry to close, so it writes nothing.
 */
function linkImportMeter(store: BudgetStore, request: LinkImportRequest, leftBytes: number): HeldMeter {
  const dailyBytes = dailyBudgetBytes(request.plan);
  const importId = crypto.randomBytes(RESERVATION_ID_BYTES).toString('hex');
  const keptUntil = Date.now() + request.deadlineMs + LINK_IMPORT_CHARGE_GRACE_MS;
  let receivedBytes = 0;
  let chargedBytes = 0;
  let closedWith: MeterVerdict | undefined;
  let wrote = false;
  const verdict = (dayBytes: number): MeterVerdict => {
    if (receivedBytes > request.limitBytes) return 'too-large';
    return dayBytes > dailyBytes ? 'day-reached' : 'ok';
  };
  const charge = async (closing: boolean): Promise<MeterVerdict> => {
    if (closedWith && receivedBytes === chargedBytes) return closedWith;
    if (!wrote && receivedBytes === 0) return 'ok';
    wrote = true;
    const totalBytes = receivedBytes;
    let dayBytes = 0;
    await store.update(request.owner, (current) => {
      const charged = chargeImport(current, { importId, totalBytes, day: getUtcDateKey(), now: Date.now(), keptUntil });
      dayBytes = charged.bytes;
      return charged;
    });
    chargedBytes = totalBytes;
    const answer = verdict(dayBytes);
    if (closing) closedWith = answer;
    return answer;
  };
  return {
    leftBytes,
    get receivedBytes() {
      return receivedBytes;
    },
    get unchargedBytes() {
      return receivedBytes - chargedBytes;
    },
    declared: (declaredBytes) => declaredOverflow(declaredBytes, { limitBytes: request.limitBytes, leftBytes }),
    count: async (bytes) => {
      receivedBytes += bytes;
      if (receivedBytes > request.limitBytes) return 'too-large';
      return receivedBytes - chargedBytes >= LINK_IMPORT_METER_BATCH_BYTES ? charge(false) : 'ok';
    },
    charge: () => charge(true),
  };
}

/**
 * Runs `run` as a link import of `request.owner`, metered against the day's bytes of `request.plan`: refused as
 * `daily-bytes` before it starts when the day has nothing left, and charged what it received however it ends. The last charge
 * is written once more when `run` did not write it or it failed; one that fails then is logged with the bytes it may leave
 * unpaid, and never replaces the outcome of `run`.
 */
export async function withLinkImportMeter<T>(
  request: LinkImportRequest,
  run: (meter: LinkImportMeter) => Promise<T>
): Promise<{ result: T } | { refusal: 'daily-bytes' }> {
  const store = activeStore();
  const leftBytes = dailyBudgetBytes(request.plan) - currentRecord(await store.read(request.owner), getUtcDateKey(), Date.now()).bytes;
  if (leftBytes <= 0) return { refusal: 'daily-bytes' };
  const meter = linkImportMeter(store, request, leftBytes);
  try {
    return { result: await run(meter) };
  } finally {
    await meter.charge().catch((err: unknown) => {
      log.error(`[UploadBudget] The last charge of a link import that received ${meter.receivedBytes} bytes failed, so up to ${meter.unchargedBytes} of them are not charged to the daily budget:`, { error: err });
    });
  }
}

/** The English sentence of a refusal of the budget of a caller of `plan`: what it may bring in, and when it may again. */
export function budgetRefusalDetail(refusal: UploadRefusal, plan: Plan): string {
  if (refusal === 'open-uploads') {
    const where = plan === 'anonymous' ? 'without an account' : `on ${PLAN_PHRASE[plan]}`;
    return `Up to ${openUploadsMax(plan)} uploads may be open at once ${where}. Finish or cancel one, then try again.`;
  }
  if (refusal === 'open-bytes') {
    return `The uploads open at once may declare ${formatBytes(openUploadBytesMax(plan))} in all on ${PLAN_PHRASE[plan]}. Finish or cancel one, then try again.`;
  }
  return `${dailyAllowance(plan)} The limit resets at midnight UTC.`;
}

/** What a caller of `plan` may bring in each day, as the sentence of a refusal names it. */
function dailyAllowance(plan: Plan): string {
  const limit = formatBytes(dailyBudgetBytes(plan));
  return plan === 'anonymous'
    ? `Without an account, uploads and link imports may total ${limit} a day.`
    : `On ${PLAN_PHRASE[plan]}, link imports may total ${limit} a day.`;
}

/** The English sentence of a link import stopped because the day of a caller of `plan` passed its budget while it read. */
export function dailyLimitReachedDetail(plan: Plan): string {
  return `${dailyAllowance(plan)} That limit was reached while this file was being read. The limit resets at midnight UTC.`;
}

/** The English sentence of a file larger than the `leftBytes` the day has left for link imports. */
export function largerThanLeftDetail(leftBytes: number): string {
  return `This file is larger than the ${formatBytes(leftBytes)} left today for link imports. The limit resets at midnight UTC.`;
}

/**
 * The bytes `callerUserId` has brought in today, open uploads included. Only the tests read it:
 * the record is written whole by its store, so this is the one read that shows what a bucket was charged.
 */
export async function bytesBroughtInToday(callerUserId: string): Promise<number> {
  return currentRecord(await activeStore().read(callerUserId), getUtcDateKey(), Date.now()).bytes;
}

/** Ends the reservation of the session `uploadId`: completed keeps its bytes charged, aborted returns them, and the link key is removed. */
export async function endUploadReservation(uploadId: string, outcome: 'completed' | 'aborted'): Promise<void> {
  const store = activeStore();
  const ref = await store.lookup(uploadId);
  if (!ref) return;
  await store.update(ref.bucket, (current) => current && closeUpload(current, ref.reservation, outcome));
  await store.unlink?.(uploadId, ref.bucket);
}
