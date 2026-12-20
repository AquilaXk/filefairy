import sharp from 'sharp';
import { availableCpus, availableMemoryBytes, parseCgroupCpuMax, parseCgroupV1CpuQuota } from '../workers/available-cpus';
import { type CpuThreadBudget, sharedCpuThreadBudget } from '../workers/cpu-thread-budget';

export { availableCpus, parseCgroupCpuMax, parseCgroupV1CpuQuota };

/**
 * Threads for the AV1 encoder inside the image library. Left alone, the library on glibc Linux without a replacement
 * allocator runs on one thread, to keep the heap from fragmenting, and the encoder takes that count from it: a 768 x 512
 * photograph took 45 ms to encode as AVIF on a 4-core machine where the reference encoder (all cores) took 31 ms, and a
 * 24-megapixel one 9.6 s against 2.9 s on 4 threads.
 *
 * A second holder of the lease is the preparation of a page for OCR (`ocr-preprocess.ts`): the enlargement and the turn
 * of a 840 x 260 scan took 30 ms of preparation on the single thread and 22 ms on the two it leases (4-core and 2-core
 * Linux VM, medians of 30 runs), and the preparation holds only a few page-sized buffers.
 *
 * The threads are leased for the length of an AVIF encode in the image library and of an OCR page preparation, and not set
 * for the process: the same threads made the WebP encode of a 1024 x 640 interface 6 ms longer (27 ms to 33 ms) and gained nothing in JPEG, because the
 * thread pool of a picture this small costs more to start than it saves.
 *
 * Peak resident memory (Linux, 4 cores; 40 conversions of a 4-megapixel picture, one 24-megapixel AVIF), against the single
 * thread it had: with `MALLOC_ARENA_MAX=2` (docker-compose.yml sets it for the worker) 0.7 times and 1.1 times, with 8
 * threads of arenas of their own 1.5 times and 1.2 times, which is why a process that did not bound its heap leases two
 * threads.
 */

/** Most threads one encode uses: the bound the AVIF command-line encoder uses (beyond it a run gains about 10%). */
export const IMAGE_MAX_THREADS = 8;
export const IMAGE_THREADS_ENV = 'VIPS_CONCURRENCY';
/**
 * Memory limit per leased thread. A thread of the AV1 encoder holds about 30 MB of working set (24-megapixel AVIF: 788 MB
 * on one thread, 932 MB on four) and the allocator keeps up to twice that after the encode, so 256 MB of limit per thread
 * leaves a wide margin: a 1 GB container leases 4 threads, a 512 MB one leases 2.
 */
export const IMAGE_THREAD_MEMORY_BYTES = 256 * 1024 * 1024;
/** Threads the image library runs on outside an AVIF encode. */
export const IMAGE_BASE_THREADS = 1;
export const MALLOC_ARENA_ENV = 'MALLOC_ARENA_MAX';
/**
 * Threads an encode may lease while the glibc heap is not bounded (`MALLOC_ARENA_MAX` unset): every thread then grows an
 * arena of its own, and 4 threads took a run of 4-megapixel conversions to 1.5 times its single-thread peak. Two threads
 * give most of the speed (a 768 x 512 photograph: 63 ms on one, 42 ms on two, 39 ms on four) at 1.1 times the peak.
 */
export const IMAGE_UNBOUNDED_HEAP_THREADS = 2;

type Env = Readonly<Record<string, string | undefined>>;

function requestedThreads(env: Env): number | null {
  const requested = Number(env[IMAGE_THREADS_ENV]);
  return Number.isInteger(requested) && requested > 0 ? requested : null;
}

/** Threads outside an encode: the operator's `VIPS_CONCURRENCY`, else one. */
export function baseImageThreads(env: Env = process.env): number {
  return requestedThreads(env) ?? IMAGE_BASE_THREADS;
}

/**
 * Threads for an AVIF encode on `cores` cores under a memory limit of `memoryBytes`: the operator's
 * `VIPS_CONCURRENCY` when it is set, else the cores, at most `IMAGE_MAX_THREADS` (`IMAGE_UNBOUNDED_HEAP_THREADS` while the
 * heap is not bounded) and at most what the memory limit pays for.
 */
export function imageThreadsFor(cores: number, memoryBytes: number = Number.POSITIVE_INFINITY, env: Env = process.env): number {
  const requested = requestedThreads(env);
  if (requested !== null) return requested;
  const heapBound = env[MALLOC_ARENA_ENV] ? IMAGE_MAX_THREADS : IMAGE_UNBOUNDED_HEAP_THREADS;
  return Math.max(1, Math.min(cores, heapBound, Math.floor(memoryBytes / IMAGE_THREAD_MEMORY_BYTES)));
}

/** The memory this process may use: the container limit when there is one, else the machine's. */
export function memoryLimitBytes(): number {
  return availableMemoryBytes();
}

/**
 * Pins the image library to its base thread count and disables the global libvips operation cache (`sharp.cache(false)`,
 * calling libvips `vips_cache_set_max(0)` per `lovell/sharp` `lib/utility.js`). On glibc Linux `MALLOC_ARENA_MAX` raises
 * the default thread count to one per core (slowing WebP), so concurrency is pinned here; conversions run on one-shot
 * distinct inputs, so keeping decoded intermediate tiles in the global LRU only retains RSS without reuse.
 */
export function pinBaseImageThreads(): number {
  sharp.cache(false);
  return sharp.concurrency(baseImageThreads());
}

/**
 * Threads a JPEG pipeline leases. A second thread lets the conversion of the 16-bit samples (the reduction to 8 bits, the dropped alpha
 * plane) overlap the JPEG encoder: the JPEG stage of a 1024 x 640 interface went from 4.2 ms to 3.7 ms and of a 640 x 640 grey drawing from 3.7 ms to 3.6 ms, with the
 * same bytes. A WebP pipeline does not take the lease: its encode of a colour picture or of a grey photograph got 2 to 16% slower on two threads
 * (a 768 x 512 photograph 17.3 ms to 20.3 ms), and only a grey drawing with an alpha plane gained. More threads make the pipeline of a
 * picture this small slower, as the lease of a photograph in AVIF says above; two is the count `IMAGE_UNBOUNDED_HEAP_THREADS` allows while
 * the heap is not bounded.
 */
export const IMAGE_PIPELINE_THREADS = 2;

/**
 * Threads for a JPEG pipeline: `IMAGE_PIPELINE_THREADS` where the cores, the heap and the memory limit allow them (see
 * `imageThreadsFor`), never fewer than the base count, which an operator's `VIPS_CONCURRENCY` sets for every operation.
 */
export function pipelineThreadsFor(cores: number, memoryBytes: number = Number.POSITIVE_INFINITY, env: Env = process.env): number {
  return Math.max(baseImageThreads(env), Math.min(IMAGE_PIPELINE_THREADS, imageThreadsFor(cores, memoryBytes, env)));
}

interface ActiveImageLease {
  requested: number;
  explicit: boolean;
  budget: CpuThreadBudget;
  claimed: number;
}

/** Active libvips thread leases in flight, and the concurrency last applied to sharp (0: none). */
const activeLeases: ActiveImageLease[] = [];
let appliedThreads = 0;

/**
 * Recomputes process-wide `sharp.concurrency()` from active leases and cooperative `CpuThreadBudget` contention.
 * - Uncontended single jobs receive their full requested thread count (preserving single-job latency).
 * - Contended budgeted jobs divide remaining non-external budget capacity across active budgeted image leases
 *   (`max(1, floor(max(1, capacity - externalClaimed) / budgetedImageLeases))`), preventing both image-vs-image
 *   and image-vs-FFmpeg/LibreOffice thread oversubscription under Linux CFS quotas.
 * - Explicit caller overrides (`threads` argument) and operator `VIPS_CONCURRENCY` remain honoured.
 */
function applyLeasedThreads(): void {
  if (activeLeases.length === 0) {
    if (appliedThreads === 0) return;
    appliedThreads = 0;
    sharp.concurrency(baseImageThreads());
    return;
  }

  let explicitTarget = 0;
  let budgetedTarget = 0;
  const operatorPinned = requestedThreads(process.env) !== null;
  const imageClaimedByBudget = new Map<CpuThreadBudget, number>();
  const budgetedCountByBudget = new Map<CpuThreadBudget, number>();
  for (const lease of activeLeases) {
    imageClaimedByBudget.set(lease.budget, (imageClaimedByBudget.get(lease.budget) ?? 0) + lease.claimed);
    if (!lease.explicit) {
      budgetedCountByBudget.set(lease.budget, (budgetedCountByBudget.get(lease.budget) ?? 0) + 1);
    }
  }

  for (const lease of activeLeases) {
    if (lease.explicit) {
      if (lease.requested > explicitTarget) explicitTarget = lease.requested;
      continue;
    }
    if (operatorPinned) {
      if (lease.requested > budgetedTarget) budgetedTarget = lease.requested;
      continue;
    }
    const stats = lease.budget.stats;
    const budgetedCount = budgetedCountByBudget.get(lease.budget) ?? 1;
    const contended = Math.max(budgetedCount, stats.activeLeases);
    const externalClaimed = Math.max(0, stats.claimedTokens - (imageClaimedByBudget.get(lease.budget) ?? 0));
    const availableForImage = Math.max(1, stats.capacity - externalClaimed);
    const effective =
      contended <= 1
        ? lease.requested
        : Math.min(lease.requested, Math.max(1, Math.floor(availableForImage / budgetedCount)));
    if (effective > budgetedTarget) budgetedTarget = effective;
  }

  const target = Math.max(explicitTarget, budgetedTarget);
  if (target === appliedThreads) return;
  appliedThreads = target;
  sharp.concurrency(target > 0 ? target : baseImageThreads());
}

async function runWithImageThreads<T>(
  encode: () => Promise<T>,
  requested: number,
  explicit: boolean,
  budget: CpuThreadBudget
): Promise<T> {
  const claimedBefore = budget.stats.claimedTokens;
  const cpuLease = budget.acquire(requested);
  const claimed = Math.max(0, budget.stats.claimedTokens - claimedBefore);
  const entry: ActiveImageLease = { requested, explicit, budget, claimed };
  activeLeases.push(entry);
  applyLeasedThreads();
  try {
    return await encode();
  } finally {
    const idx = activeLeases.indexOf(entry);
    if (idx !== -1) activeLeases.splice(idx, 1);
    cpuLease.release();
    applyLeasedThreads();
  }
}

/**
 * Runs `encode` with the image library on leased threads coordinated through `CpuThreadBudget`.
 * Single uncontended jobs get full `imageThreadsFor(...)`; concurrent jobs share `budget.capacity`
 * to avoid libvips thread oversubscription under Linux CFS quotas. Passing an explicit `threads`
 * count preserves that exact floor while still registering a cooperative token lease.
 */
export async function withImageThreads<T>(
  encode: () => Promise<T>,
  threads?: number,
  budget: CpuThreadBudget = sharedCpuThreadBudget
): Promise<T> {
  const explicit = threads !== undefined;
  const requested = explicit ? threads : imageThreadsFor(availableCpus(), memoryLimitBytes());
  return runWithImageThreads(encode, requested, explicit, budget);
}

/** `withImageThreads` for the pipeline of a JPEG encode. */
export function withPipelineThreads<T>(
  encode: () => Promise<T>,
  budget: CpuThreadBudget = sharedCpuThreadBudget
): Promise<T> {
  return runWithImageThreads(encode, pipelineThreadsFor(availableCpus(), memoryLimitBytes()), false, budget);
}
