import type { ConversionJobData, ConversionJobResult } from '../types';
import type { Job, JobState } from './bullmq-engine';
import { conversionQueue } from './conversion-queue';
import { graphScheduler } from './graph/scheduler';
import type { GraphExecutionState, GraphListOptions, GraphStatus } from './graph/scheduler-types';

/**
 * The newest `limit` jobs of `userId` in `states` that a client lists. A graph is run, charged and cancelled as one job, so
 * the node jobs it queues are left out (by the queue, before the page is counted, so a caller whose recent jobs are nearly all graph
 * nodes still gets a full page); the graph is read and cancelled by its own id. A Redis queue reads the ids of the caller's jobs
 * once and their jobs until the page is full.
 */
export async function listVisibleJobs(
  userId: string,
  states: JobState[],
  limit: number,
  options: ListVisibleWorkOptions = {}
): Promise<Job<ConversionJobData, ConversionJobResult>[]> {
  return conversionQueue.getJobsByUser(userId, states, limit, 0, {
    excludeGraphNodes: true,
    summaryOnly: true,
    ...(options.cursor ? { before: options.cursor } : {}),
    ...(options.tag !== undefined ? { tag: options.tag } : {}),
  });
}

/** One entry of a list a client reads: a queue job, or a graph, which has no queue job of its own. */
export type ListedWork =
  | { kind: 'job'; job: Job<ConversionJobData, ConversionJobResult>; createdAt: number; id: string; tag?: string }
  | { kind: 'graph'; graph: GraphExecutionState; createdAt: number; id: string; tag?: string };

export interface JobListCursor {
  createdAt: number;
  id: string;
}

export interface ListVisibleWorkOptions {
  tag?: string;
  cursor?: JobListCursor;
}

export interface ListedWorkPage {
  items: ListedWork[];
  nextCursor: string | null;
}

const MAX_CURSOR_LENGTH = 512;
const MAX_CURSOR_ID_LENGTH = 128;

/** Encodes a keyset pagination cursor for `(createdAt DESC, id DESC)` ordering. */
export function encodeJobListCursor(cursor: JobListCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.createdAt, id: cursor.id }), 'utf8').toString('base64url');
}

/** Decodes a keyset pagination cursor; returns null when malformed. */
export function decodeJobListCursor(raw: string): JobListCursor | null {
  if (!raw || raw.length > MAX_CURSOR_LENGTH) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { t, id } = parsed as { t?: unknown; id?: unknown };
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) return null;
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_CURSOR_ID_LENGTH) return null;
    return { createdAt: t, id };
  } catch {
    return null;
  }
}

function compareWorkDesc(a: ListedWork, b: ListedWork): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  if (b.id > a.id) return 1;
  if (b.id < a.id) return -1;
  return 0;
}

function isAfterCursor(item: ListedWork, cursor: JobListCursor): boolean {
  if (item.createdAt < cursor.createdAt) return true;
  if (item.createdAt > cursor.createdAt) return false;
  return item.id < cursor.id;
}

/**
 * The graph statuses a filter on job states asks for. A running graph is unfinished work, so it answers to `waiting` and
 * `active`; the ended statuses are the same words. No graph is `delayed`.
 */
function graphStatusesOf(states: readonly JobState[]): GraphStatus[] {
  const wanted = new Set<GraphStatus>();
  for (const state of states) {
    if (state === 'waiting' || state === 'active') wanted.add('running');
    else if (state === 'completed' || state === 'failed' || state === 'cancelled') wanted.add(state);
  }
  return [...wanted];
}

/** The state of a graph in the words of a queue job: a running graph is `active`. */
export function graphJobState(status: GraphStatus): JobState {
  return status === 'running' ? 'active' : status;
}

/** When the first node of a graph started, as the processing time of its job. */
export function graphProcessedOn(graph: GraphExecutionState): number | undefined {
  const started = Object.values(graph.nodes).flatMap((node) => (node.startedAt === undefined ? [] : [node.startedAt]));
  return started.length > 0 ? Math.min(...started) : undefined;
}

async function listMatchingGraphs(
  userId: string,
  limit: number,
  graphStatuses: GraphStatus[],
  options?: GraphListOptions
): Promise<GraphExecutionState[]> {
  if (graphStatuses.length === 0) return [];
  if (graphScheduler.listGraphSummariesOfUser) {
    return graphScheduler.listGraphSummariesOfUser(userId, limit, graphStatuses, options);
  }
  return graphScheduler.listGraphsOfUser(userId, limit, graphStatuses, options);
}

/**
 * Cursor-paginated, optionally tag-filtered list of jobs and graphs for `userId` in `states`,
 * sorted deterministically by `(createdAt DESC, id DESC)`.
 */
export async function listVisibleWorkPage(
  userId: string,
  states: JobState[],
  limit: number,
  options: ListVisibleWorkOptions = {}
): Promise<ListedWorkPage> {
  if (limit <= 0) {
    return { items: [], nextCursor: null };
  }
  const graphStatuses = graphStatusesOf(states);
  const fetchLimit = limit + 1;
  const graphOptions: GraphListOptions | undefined =
    options.cursor || options.tag !== undefined
      ? {
          ...(options.cursor ? { before: options.cursor } : {}),
          ...(options.tag !== undefined ? { tag: options.tag } : {}),
        }
      : undefined;
  const [jobs, graphs] = await Promise.all([
    listVisibleJobs(userId, states, fetchLimit, options),
    listMatchingGraphs(userId, fetchLimit, graphStatuses, graphOptions),
  ]);
  let work: ListedWork[] = [
    ...jobs.map((job): ListedWork => ({
      kind: 'job',
      job,
      createdAt: job.timestamp,
      id: job.id,
      tag: job.data?.tag,
    })),
    ...graphs.map((graph): ListedWork => ({
      kind: 'graph',
      graph,
      createdAt: graph.createdAt,
      id: graph.graphId,
      tag: graph.tag,
    })),
  ];
  if (options.tag !== undefined) {
    work = work.filter((item) => item.tag === options.tag);
  }
  work.sort(compareWorkDesc);
  if (options.cursor) {
    work = work.filter((item) => isAfterCursor(item, options.cursor!));
  }
  const hasMore = work.length > limit;
  const page = work.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page,
    nextCursor: hasMore && last ? encodeJobListCursor({ createdAt: last.createdAt, id: last.id }) : null,
  };
}

/**
 * The newest `limit` jobs and graphs of `userId` in `states`, newest first. The queues are read once (see `listVisibleJobs`) and
 * so is the index of the user's graphs (`listGraphsOfUser`), each for the page asked for, then the two are merged by creation time.
 */
export async function listVisibleWork(userId: string, states: JobState[], limit: number): Promise<ListedWork[]> {
  const { items } = await listVisibleWorkPage(userId, states, limit);
  return items;
}
