/**
 * What keeps the probe from hurting the service it watches: at most MAX_IN_FLIGHT requests at once, a pause for as long as a 429
 * or 503 asks (`Retry-After`), a readiness check before the first job, every HEALTH_EVERY_JOBS jobs and after any 5xx with a doubling
 * wait when it is not healthy, a stop after MAX_CONSECUTIVE_5XX answers of 5xx in a row, a stop when the credits fall to the reserve,
 * and a wall-clock cap per mode. The service's readiness route shows a caller without the admin scope only `{ status }`, so
 * "load" is read from that status and from the refusals of the jobs themselves, not from a queue depth.
 *
 * The shape (consecutive-failure breaker, honoured Retry-After, bounded concurrency) is the one of p-limit and p-retry (MIT) and of
 * the abort-on-fail thresholds of k6 (AGPL: behaviour only, no code), as bench/production/PROVENANCE.md records.
 */
import { retryDelayMs } from '../http-retry';
import { HEALTH_BACKOFF_START_MS, HEALTH_BACKOFF_TRIES, HEALTH_EVERY_JOBS, MAX_CONSECUTIVE_5XX, MAX_IN_FLIGHT } from './config';
import type { StopReason } from './types';

/** The longest pause a Retry-After may ask for; a longer one (credits used up until the next day) ends the run instead of waiting. */
export const MAX_RETRY_AFTER_MS = 120_000;

export class StopRun extends Error {
  constructor(
    readonly reason: StopReason,
    message: string
  ) {
    super(message);
    this.name = 'StopRun';
  }
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export interface GovernorOptions {
  timeCapMs: number;
  creditReserve: number;
  /** Optional hard ceiling on cumulative credits spent in one run. */
  creditBudget?: number;
  /** Whether the service's readiness route answers healthy. */
  healthy: () => Promise<boolean>;
  clock?: Clock;
}

export class Governor {
  private readonly clock: Clock;
  private readonly startedAt: number;
  private blockedUntil = 0;
  private consecutive5xx = 0;
  private jobsSinceHealth = HEALTH_EVERY_JOBS;
  private credits: number | null = null;
  private spentCredits = 0;
  private pendingCredits = 0;
  private checking: Promise<void> | null = null;
  private stopped: StopRun | null = null;

  constructor(private readonly options: GovernorOptions) {
    this.clock = options.clock ?? systemClock;
    this.startedAt = this.clock.now();
  }

  get stop(): StopRun | null {
    return this.stopped;
  }

  /** Cumulative credits spent by settled billable jobs in this run. */
  get creditsSpent(): number {
    return this.spentCredits;
  }

  /** Waits until a job may start, or throws StopRun. `cost` is the credits the job will take. */
  async admit(cost: number, options?: { retry?: boolean }): Promise<void> {
    this.throwIfStopped();
    if (this.clock.now() - this.startedAt >= this.options.timeCapMs) this.halt('time-cap', `the time cap of ${Math.round(this.options.timeCapMs / 60_000)} min is spent`);
    if (this.credits !== null && this.credits < this.options.creditReserve + cost) {
      this.halt('credits', `${this.credits} credits left, below the reserve of ${this.options.creditReserve} plus the ${cost} of the next job`);
    }
    const reserveNow = options?.retry !== true;
    if (reserveNow && this.options.creditBudget !== undefined && this.spentCredits + this.pendingCredits + cost > this.options.creditBudget) {
      this.halt(
        'credit-budget',
        `spending ${cost} credits would exceed the run budget of ${this.options.creditBudget} (spent ${this.spentCredits}, in-flight ${this.pendingCredits})`
      );
    }
    if (reserveNow) this.pendingCredits += cost;
    try {
      const wait = this.blockedUntil - this.clock.now();
      if (wait > 0) await this.clock.sleep(wait);
      if (this.jobsSinceHealth >= HEALTH_EVERY_JOBS) await this.checkHealth();
      this.jobsSinceHealth += 1;
      this.throwIfStopped();
    } catch (error) {
      if (reserveNow) this.pendingCredits = Math.max(0, this.pendingCredits - cost);
      throw error;
    }
  }

  /** Releases a job's in-flight credit reservation and adds its settled spend (boolean or explicit credit count including surcharges). */
  settle(reserved: number, charged: boolean | number): void {
    this.pendingCredits = Math.max(0, this.pendingCredits - reserved);
    if (typeof charged === 'number') {
      if (Number.isFinite(charged) && charged > 0) this.spentCredits += charged;
    } else if (charged) {
      this.spentCredits += reserved;
    }
  }

  /** Records a finished request that was not a 5xx; `creditsRemaining` is what the account reported, when it did. */
  succeeded(creditsRemaining: number | null): void {
    this.consecutive5xx = 0;
    if (creditsRemaining !== null) this.credits = creditsRemaining;
  }

  /**
   * Records a 5xx, a timeout or a lost connection. The MAX_CONSECUTIVE_5XX-th in a row ends the run, but not by throwing here: the job
   * that failed still gets its record, and the next `admit` stops the run.
   */
  serverFailed(what: string): void {
    this.consecutive5xx += 1;
    this.jobsSinceHealth = HEALTH_EVERY_JOBS;
    if (this.consecutive5xx >= MAX_CONSECUTIVE_5XX) this.stopped ??= new StopRun('consecutive-5xx', `${this.consecutive5xx} answers of 5xx in a row, the last: ${what}`);
  }

  /**
   * Records a 429 or a 503 that asks to wait: every job holds until the time the server named has passed. Returns the pause. A wait
   * longer than MAX_RETRY_AFTER_MS ends the run, as that is a limit that will not clear while the run lasts.
   */
  busy(status: number, retryAfter: string | null, tryNumber: number): number {
    const asked = /^\s*\d+\s*$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : 0;
    if (asked > MAX_RETRY_AFTER_MS) this.halt('rate-limit-too-long', `HTTP ${status} asks to wait ${Math.round(asked / 1000)} s`);
    const pause = retryDelayMs(tryNumber, status, retryAfter, this.clock.now());
    this.blockedUntil = Math.max(this.blockedUntil, this.clock.now() + pause);
    return pause;
  }

  /** The key was refused: every later job would be too. */
  rejectedKey(status: number): never {
    this.halt('auth', `the API key was refused with HTTP ${status}`);
  }

  private halt(reason: StopReason, message: string): never {
    this.stopped ??= new StopRun(reason, message);
    throw this.stopped;
  }

  private throwIfStopped(): void {
    if (this.stopped !== null) throw this.stopped;
  }

  private checkHealth(): Promise<void> {
    this.checking ??= this.waitUntilHealthy().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async waitUntilHealthy(): Promise<void> {
    let pause = HEALTH_BACKOFF_START_MS;
    for (let attempt = 0; attempt < HEALTH_BACKOFF_TRIES; attempt++) {
      if (await this.options.healthy()) {
        this.jobsSinceHealth = 0;
        return;
      }
      await this.clock.sleep(pause);
      pause *= 2;
    }
    if (await this.options.healthy()) {
      this.jobsSinceHealth = 0;
      return;
    }
    this.halt('unhealthy', `the readiness route was not healthy after ${HEALTH_BACKOFF_TRIES} waits`);
  }
}

/**
 * Runs `task` over `items` with at most `limit` in flight (never more than MAX_IN_FLIGHT), in order of start. A worker that throws
 * StopRun stops the others from taking another item; the items left are returned as `rest`. Any other error is the task's bug and
 * rejects the call.
 */
export async function runLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<{ results: R[]; rest: T[] }> {
  const width = Math.max(1, Math.min(limit, MAX_IN_FLIGHT, items.length));
  const results: R[] = [];
  let next = 0;
  let halted = false;
  const worker = async (): Promise<void> => {
    while (!halted && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        if (!(error instanceof StopRun)) throw error;
        halted = true;
        next = Math.min(next, index);
      }
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  const rest = items.filter((_, index) => !(index in results));
  return { results: results.filter((_, index) => index in results), rest };
}
