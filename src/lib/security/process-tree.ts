import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { readConfigVar } from '../config';

/**
 * Process-tree discovery and memory accounting (RSS and Linux `/proc/<pid>/smaps_rollup` PSS/USS)
 * for sandboxed conversion subprocesses (docs/policy-decisions.md, entries 309 and 330).
 */

const PS_TIMEOUT_MS = 1000;
const PS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/**
 * Hard cap on processes traversed per sandboxed run. Exceeding this indicates a fork bomb or
 * runaway process tree; callers treat a null/Infinity result as exceeding the memory limit (fail-closed).
 */
export const MAX_TREE_PIDS = 4096;
const KIB_PER_MIB = 1024;
const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = KIB_PER_MIB * BYTES_PER_KIB;

const MEMORY_PRESSURE_RATIO = 0.75;
const LINUX_POLL_MIN_MS = 50;
const LINUX_POLL_INITIAL_MS = 100;
const NON_LINUX_POLL_MIN_MS = 100;
const NON_LINUX_POLL_INITIAL_MS = 150;
const POLL_MAX_MS = 250;
const POLL_STEP_MS = 50;

/** Initial adaptive memory poll interval (ms) for the current platform. */
export function initialMemoryPollDelayMs(platform: NodeJS.Platform = process.platform): number {
  return platform === 'linux' ? LINUX_POLL_INITIAL_MS : NON_LINUX_POLL_INITIAL_MS;
}

/**
 * Adaptive polling interval (ms) for sandbox process-tree memory checks: tightens to the minimum
 * interval once resident memory reaches 75% of `limitMb`, and backs off up to 250ms while well below.
 */
export function nextMemoryPollDelayMs(
  memoryMb: number | null,
  limitMb: number,
  currentDelayMs: number,
  platform: NodeJS.Platform = process.platform
): number {
  const minMs = platform === 'linux' ? LINUX_POLL_MIN_MS : NON_LINUX_POLL_MIN_MS;
  const baseMs = initialMemoryPollDelayMs(platform);
  if (memoryMb !== null && limitMb > 0 && memoryMb >= limitMb * MEMORY_PRESSURE_RATIO) {
    return minMs;
  }
  return Math.min(POLL_MAX_MS, Math.max(baseMs, currentDelayMs + POLL_STEP_MS));
}

function parseChildPidList(raw: string): number[] {
  const children: number[] = [];
  for (const token of raw.trim().split(/\s+/)) {
    if (!token) continue;
    const childPid = Number(token);
    if (Number.isInteger(childPid) && childPid > 0) children.push(childPid);
  }
  return children;
}

/**
 * Collects `rootPid` and all reachable descendant PIDs via breadth-first traversal with cycle
 * detection (`visited` set). Returns the list with `rootPid` first, or `null` if more than
 * `maxPids` unique PIDs are discovered.
 */
export function descendantPids(
  rootPid: number,
  childrenOf: (pid: number) => readonly number[],
  maxPids = MAX_TREE_PIDS
): number[] | null {
  const visited = new Set<number>([rootPid]);
  const order: number[] = [rootPid];
  if (visited.size > maxPids) return null;

  for (let cursor = 0; cursor < order.length; cursor += 1) {
    const current = order[cursor];
    for (const child of childrenOf(current)) {
      if (visited.has(child)) continue;
      visited.add(child);
      if (visited.size > maxPids) return null;
      order.push(child);
    }
  }
  return order;
}

/** Async BFS variant of `descendantPids` that resolves each tree level concurrently. */
export async function descendantPidsAsync(
  rootPid: number,
  childrenOf: (pid: number) => Promise<readonly number[]>,
  maxPids = MAX_TREE_PIDS
): Promise<number[] | null> {
  const visited = new Set<number>([rootPid]);
  const order: number[] = [rootPid];
  if (visited.size > maxPids) return null;

  let frontier: number[] = [rootPid];
  while (frontier.length > 0) {
    const childLists = await Promise.all(frontier.map((pid) => childrenOf(pid)));
    const nextFrontier: number[] = [];
    for (const list of childLists) {
      for (const child of list) {
        if (visited.has(child)) continue;
        visited.add(child);
        if (visited.size > maxPids) return null;
        order.push(child);
        nextFrontier.push(child);
      }
    }
    frontier = nextFrontier;
  }
  return order;
}

/** Reads direct child PIDs of `pid` on Linux from `/proc/<pid>/task/<tid>/children`. */
function readLinuxChildren(pid: number): number[] {
  let taskIds: string[];
  try {
    taskIds = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const children: number[] = [];
  for (const tid of taskIds) {
    let raw: string;
    try {
      raw = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf-8');
    } catch {
      continue;
    }
    children.push(...parseChildPidList(raw));
  }
  return children;
}

/** Async non-blocking variant of `readLinuxChildren` using `fs.promises`. */
async function readLinuxChildrenAsync(pid: number): Promise<number[]> {
  let taskIds: string[];
  try {
    taskIds = await fs.promises.readdir(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const rawLists = await Promise.all(
    taskIds.map((tid) => fs.promises.readFile(`/proc/${pid}/task/${tid}/children`, 'utf-8').catch(() => ''))
  );
  const children: number[] = [];
  for (const raw of rawLists) {
    if (raw) children.push(...parseChildPidList(raw));
  }
  return children;
}

/** Sums resident memory in MB across `pids`; returns null if `pids[0]` cannot be read. */
function sumResidentMb(pids: readonly number[], residentMb: (pid: number) => number | null): number | null {
  if (residentMb(pids[0]) === null) return null;
  let total = 0;
  for (const pid of pids) total += residentMb(pid) ?? 0;
  return total;
}

function parsePsTreeOutput(output: string, pid: number, maxPids: number): number | null {
  const byParent = new Map<number, number[]>();
  const rssKbByPid = new Map<number, number>();
  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 3) continue;
    const id = Number(cols[0]);
    const parent = Number(cols[1]);
    const rss = Number(cols[2]);
    if (!Number.isFinite(id) || !Number.isFinite(parent) || !Number.isFinite(rss)) continue;
    rssKbByPid.set(id, rss);
    const list = byParent.get(parent);
    if (list) list.push(id);
    else byParent.set(parent, [id]);
  }

  if (!rssKbByPid.has(pid)) return null;
  const tree = descendantPids(pid, (id) => byParent.get(id) ?? [], maxPids);
  if (tree === null) return Number.POSITIVE_INFINITY;
  let totalKb = 0;
  for (const id of tree) totalKb += rssKbByPid.get(id) ?? 0;
  return totalKb / KIB_PER_MIB;
}

let cachedPsBin: string | undefined;
function resolvePsBin(): string {
  if (cachedPsBin === undefined) {
    cachedPsBin = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
  }
  return cachedPsBin;
}

/** Computes process-tree RSS in MB via `ps` on non-Linux hosts; returns null if `ps` fails or PID is absent. */
function psTreeMb(pid: number, maxPids: number): number | null {
  let output: string;
  try {
    output = execFileSync(resolvePsBin(), ['-axo', 'pid=,ppid=,rss='], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER_BYTES,
      env: { PATH: '/bin:/usr/bin', NODE_ENV: readConfigVar('NODE_ENV') ?? 'production' } as NodeJS.ProcessEnv,
    });
  } catch {
    return null;
  }
  return parsePsTreeOutput(output, pid, maxPids);
}

/** Non-blocking async variant of `psTreeMb` using `child_process.execFile`. */
function psTreeMbAsync(pid: number, maxPids: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      resolvePsBin(),
      ['-axo', 'pid=,ppid=,rss='],
      {
        encoding: 'utf-8',
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER_BYTES,
        env: { PATH: '/bin:/usr/bin', NODE_ENV: readConfigVar('NODE_ENV') ?? 'production' } as NodeJS.ProcessEnv,
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(null);
          return;
        }
        resolve(parsePsTreeOutput(stdout, pid, maxPids));
      }
    );
  });
}

/**
 * Total resident memory (MB) of `pid` and all descendants. Returns `Infinity` when the tree
 * exceeds `maxPids` (fail-closed) or `null` when `pid` is no longer running.
 */
export function getProcessTreeRssMb(
  pid: number,
  residentMb: (pid: number) => number | null,
  maxPids = MAX_TREE_PIDS
): number | null {
  if (process.platform !== 'linux') return psTreeMb(pid, maxPids);
  const tree = descendantPids(pid, readLinuxChildren, maxPids);
  return tree === null ? Number.POSITIVE_INFINITY : sumResidentMb(tree, residentMb);
}

/** Unique set size (USS), proportional set size (PSS), and swapped bytes from Linux `smaps_rollup`. */
export interface SmapsRollup {
  uss: number;
  pss: number;
  swap: number;
}

function parseKibFieldBytes(line: string, colonIndex: number): number {
  const rest = line.slice(colonIndex + 1).trim();
  const spaceIndex = rest.search(/\s/);
  const numericToken = spaceIndex >= 0 ? rest.slice(0, spaceIndex) : rest;
  return Number(numericToken) * BYTES_PER_KIB;
}

/**
 * Parses Linux `/proc/<pid>/smaps_rollup` output (kernel `fs/proc/task_mmu.c`): sums `Private_*`
 * counters into `uss` and reads `Pss` and `Swap`, converting kB fields to bytes.
 */
export function parseSmapsRollup(text: string): SmapsRollup {
  let uss = 0;
  let pss = 0;
  let swap = 0;
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon);
    if (key.startsWith('Private_')) {
      uss += parseKibFieldBytes(line, colon);
    } else if (key === 'Pss') {
      pss = parseKibFieldBytes(line, colon);
    } else if (key === 'Swap') {
      swap = parseKibFieldBytes(line, colon);
    }
  }
  return { uss, pss, swap };
}

/** Reads a Linux process's proportional set size in MB, or null if `/proc/<pid>/smaps_rollup` is unavailable. */
export function readProcessPssMb(pid: number): number | null {
  try {
    const { pss } = parseSmapsRollup(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf-8'));
    return Number.isFinite(pss) ? pss / BYTES_PER_MIB : null;
  } catch {
    return null;
  }
}

/** Async non-blocking variant of `readProcessPssMb`. */
export async function readProcessPssMbAsync(pid: number): Promise<number | null> {
  try {
    const { pss } = parseSmapsRollup(await fs.promises.readFile(`/proc/${pid}/smaps_rollup`, 'utf-8'));
    return Number.isFinite(pss) ? pss / BYTES_PER_MIB : null;
  } catch {
    return null;
  }
}

/** Sums proportional memory in MB across `pids`, falling back to each PID's RSS when PSS cannot be read. */
function sumProportionalMb(
  pids: readonly number[],
  residentMb: (pid: number) => number | null,
  proportionalMb: (pid: number) => number | null
): number {
  let total = 0;
  for (const pid of pids) total += proportionalMb(pid) ?? residentMb(pid) ?? 0;
  return total;
}

/**
 * Process-tree memory (MB) enforced against `limitMb`. On Linux, reads the fast RSS sum first
 * (an upper bound on PSS) and only inspects `/proc/<pid>/smaps_rollup` when the RSS sum exceeds
 * `limitMb`. Returns `Infinity` past `maxPids` or `null` when the root process does not exist.
 */
export function getProcessTreeMemoryMb(
  pid: number,
  residentMb: (pid: number) => number | null,
  limitMb: number,
  maxPids = MAX_TREE_PIDS,
  proportionalMb: (pid: number) => number | null = readProcessPssMb
): number | null {
  if (process.platform !== 'linux') return psTreeMb(pid, maxPids);
  const tree = descendantPids(pid, readLinuxChildren, maxPids);
  if (tree === null) return Number.POSITIVE_INFINITY;
  const resident = sumResidentMb(tree, residentMb);
  return resident === null || resident <= limitMb ? resident : sumProportionalMb(tree, residentMb, proportionalMb);
}

/** Non-blocking async variant of `getProcessTreeMemoryMb` so periodic polling never stalls the event loop. */
export async function getProcessTreeMemoryMbAsync(
  pid: number,
  residentMbAsync: (pid: number) => Promise<number | null>,
  limitMb: number,
  maxPids = MAX_TREE_PIDS,
  proportionalMbAsync: (pid: number) => Promise<number | null> = readProcessPssMbAsync
): Promise<number | null> {
  if (process.platform !== 'linux') return psTreeMbAsync(pid, maxPids);
  const tree = await descendantPidsAsync(pid, readLinuxChildrenAsync, maxPids);
  if (tree === null) return Number.POSITIVE_INFINITY;
  const residentValues = await Promise.all(tree.map((id) => residentMbAsync(id)));
  if (residentValues[0] === null) return null;
  let residentTotal = 0;
  for (const val of residentValues) residentTotal += val ?? 0;
  if (residentTotal <= limitMb) return residentTotal;
  const pssValues = await Promise.all(tree.map((id) => proportionalMbAsync(id)));
  let total = 0;
  for (let i = 0; i < tree.length; i += 1) {
    total += pssValues[i] ?? residentValues[i] ?? 0;
  }
  return total;
}

/** Non-blocking async resident set size (RSS) read in MB for a single process. */
export async function getProcessRssMbAsync(pid: number): Promise<number | null> {
  try {
    if (process.platform === 'linux') {
      const raw = await fs.promises.readFile(`/proc/${pid}/statm`, 'utf-8');
      const parts = raw.trim().split(/\s+/);
      const residentPages = parseInt(parts[1], 10);
      return !isNaN(residentPages) ? (residentPages * 4096) / (1024 * 1024) : null;
    }
    return await new Promise<number | null>((resolve) => {
      execFile(
        resolvePsBin(),
        ['-o', 'rss=', '-p', String(pid)],
        {
          encoding: 'utf-8',
          timeout: PS_TIMEOUT_MS,
          env: { PATH: '/bin:/usr/bin', NODE_ENV: readConfigVar('NODE_ENV') ?? 'production' } as NodeJS.ProcessEnv,
        },
        (err, stdout) => {
          if (err || typeof stdout !== 'string') {
            resolve(null);
            return;
          }
          const rssKb = parseInt(stdout.trim(), 10);
          resolve(!isNaN(rssKb) ? rssKb / KIB_PER_MIB : null);
        }
      );
    });
  } catch {
    return null;
  }
}

/** Non-blocking async walk through `levels` wrapper processes to locate the watched child PID on Linux. */
export async function memoryWatchPidAsync(pid: number, levels: number): Promise<number> {
  if (levels === 0 || process.platform !== 'linux') return pid;
  let current = pid;
  for (let level = 0; level < levels; level += 1) {
    try {
      const raw = await fs.promises.readFile(`/proc/${current}/task/${current}/children`, 'utf-8');
      const [child] = raw.trim().split(/\s+/);
      const childPid = Number(child);
      if (!Number.isInteger(childPid) || childPid <= 0) return current;
      current = childPid;
    } catch {
      return current;
    }
  }
  return current;
}

/**
 * Starts a non-overlapping, adaptive async memory watch for a sandboxed process tree.
 * Returns a stop function that cancels pending timers and ignores late async replies.
 */
export function startAdaptiveMemoryWatch(params: {
  rootPid: () => number | undefined;
  levelsAboveProgram: number;
  limitMb: number;
  isSettled: () => boolean;
  onExceeded: () => void;
}): () => void {
  let stopped = false;
  let delayMs = initialMemoryPollDelayMs();
  let timer: NodeJS.Timeout | null = null;

  const scheduleNext = (nextDelayMs: number): void => {
    if (stopped || params.isSettled()) return;
    timer = setTimeout(() => {
      timer = null;
      void pollOnce();
    }, nextDelayMs);
    timer.unref?.();
  };

  const pollOnce = async (): Promise<void> => {
    try {
      if (stopped || params.isSettled()) return;
      const pid = params.rootPid();
      if (!pid) return;
      const targetPid = await memoryWatchPidAsync(pid, params.levelsAboveProgram);
      if (stopped || params.isSettled()) return;
      const memoryMb = await getProcessTreeMemoryMbAsync(targetPid, getProcessRssMbAsync, params.limitMb);
      if (stopped || params.isSettled()) return;
      if (memoryMb !== null && memoryMb > params.limitMb) {
        params.onExceeded();
        return;
      }
      delayMs = nextMemoryPollDelayMs(memoryMb, params.limitMb, delayMs);
      scheduleNext(delayMs);
    } catch {
      if (!stopped && !params.isSettled()) {
        delayMs = nextMemoryPollDelayMs(null, params.limitMb, delayMs);
        scheduleNext(delayMs);
      }
    }
  };

  scheduleNext(delayMs);

  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
