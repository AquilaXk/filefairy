import { AsyncLocalStorage } from 'node:async_hooks';
import type { Sharp } from 'sharp';
import { JOB_DEADLINE_AT } from './job-time';

/**
 * Wall-clock ceiling of the image library's own processing: libvips runs native work on its thread pool and can hang
 * indefinitely with no timeout of its own, while the job's signal only reaches the JavaScript side. The timeout is
 * set on every pipeline the image conversion path opens through `boundSharp` and is held to the job's deadline minus a
 * short headroom, so a stuck decode or encode fails and frees the worker before the synchronous request reaches the
 * edge or the job deadline.
 */
export const DEFAULT_SHARP_TIMEOUT_SECONDS = 120;
export const SHARP_TIMEOUT_HEADROOM_MS = 2_000;
export const MAX_SHARP_TIMEOUT_SECONDS = 3600;

interface ImageOperationScope {
  deadlineAt?: number;
}

type Deadlined = { [JOB_DEADLINE_AT]?: number };

const scopes = new AsyncLocalStorage<ImageOperationScope>();

/** Runs `operation` with the deadline of `options` visible to the image pipelines it opens. */
export function withImageOperationDeadline<T>(options: object | undefined, operation: () => T): T {
  const raw = (options as Deadlined | undefined)?.[JOB_DEADLINE_AT];
  const deadlineAt = typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  return scopes.run({ deadlineAt }, operation);
}

/** Seconds the image library may spend on a pipeline opened now: the job's remaining time less headroom. */
export function sharpTimeoutSeconds(now: number = Date.now()): number {
  const deadlineAt = scopes.getStore()?.deadlineAt;
  if (deadlineAt === undefined) return DEFAULT_SHARP_TIMEOUT_SECONDS;
  const remainingMs = deadlineAt - now - SHARP_TIMEOUT_HEADROOM_MS;
  return Math.max(1, Math.min(MAX_SHARP_TIMEOUT_SECONDS, Math.floor(remainingMs / 1000)));
}

/** Applies the bounded processing timeout of the current conversion to `pipeline` and returns it. */
export function boundSharp<T extends Sharp>(pipeline: T): T {
  pipeline.timeout({ seconds: sharpTimeoutSeconds() });
  return pipeline;
}
