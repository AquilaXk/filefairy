import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/**
 * Process-tree discovery and memory accounting (RSS and Linux `/proc/<pid>/smaps_rollup` PSS/USS)
 * for sandboxed conversion subprocesses (docs/policy-decisions.md, entries 309 and 330).
 */

const PS_TIMEOUT_MS = 1000;
/**
 * Hard cap on processes traversed per sandboxed run. Exceeding this indicates a fork bomb or
 * runaway process tree; callers treat a null/Infinity result as exceeding the memory limit (fail-closed).
 */
export const MAX_TREE_PIDS = 4096;
const KIB_PER_MIB = 1024;
const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = KIB_PER_MIB * BYTES_PER_KIB;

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
    for (const token of raw.trim().split(/\s+/)) {
      if (!token) continue;
      const childPid = Number(token);
      if (Number.isInteger(childPid) && childPid > 0) children.push(childPid);
    }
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

/** Computes process-tree RSS in MB via `ps` on non-Linux hosts; returns null if `ps` fails or PID is absent. */
function psTreeMb(pid: number, maxPids: number): number | null {
  const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
  let output: string;
  try {
    output = execFileSync(psBin, ['-axo', 'pid=,ppid=,rss='], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PS_TIMEOUT_MS,
      env: { PATH: '/bin:/usr/bin', NODE_ENV: process.env.NODE_ENV ?? 'production' } as NodeJS.ProcessEnv,
    });
  } catch {
    return null;
  }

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
