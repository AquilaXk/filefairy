import { spawnSync } from 'node:child_process';
import os from 'node:os';

/** Linux syscall number for `landlock_create_ruleset` (identical on x86_64 and arm64 since Linux 5.13). */
const NR_LANDLOCK_CREATE_RULESET = 444;
const LANDLOCK_CREATE_RULESET_VERSION = 1;
const LANDLOCK_ABI_NET_ACCESS = 4;
const LANDLOCK_ABI_SIGNAL_SCOPE = 6;

function queryLandlockAbi(): number | null {
  if (process.platform !== 'linux') return null;
  const probe = spawnSync(
    'python3',
    ['-c', `import ctypes; print(ctypes.CDLL(None).syscall(${NR_LANDLOCK_CREATE_RULESET}, 0, 0, ${LANDLOCK_CREATE_RULESET_VERSION}))`],
    { encoding: 'utf-8', timeout: 2_000 }
  );
  if (probe.status === 0) {
    const abi = Number(probe.stdout.trim());
    if (Number.isInteger(abi) && abi >= 0) return abi;
  }
  return null;
}

function linuxKernelAtLeast(minMajor: number, minMinor: number): boolean {
  const [major = 0, minor = 0] = os.release().split('.').map((part) => Number.parseInt(part, 10));
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/**
 * Reports whether this Linux kernel supports Landlock ABI v4+ TCP network access rules (`LANDLOCK_ACCESS_NET_*_TCP`, Linux 6.7+).
 * Queries the kernel directly when `python3` is present and falls back to `os.release()` >= 6.7 otherwise.
 */
export function supportsLandlockNetAccess(): boolean {
  if (process.platform !== 'linux') return false;
  const abi = queryLandlockAbi();
  if (abi !== null) return abi >= LANDLOCK_ABI_NET_ACCESS;
  return linuxKernelAtLeast(6, 7);
}

/**
 * Reports whether this Linux kernel supports Landlock ABI v6 IPC scoping (`LANDLOCK_SCOPE_SIGNAL`, Linux 6.12+).
 * Queries the kernel directly when `python3` is present and falls back to `os.release()` >= 6.12 otherwise.
 */
export function supportsLandlockSignalScope(): boolean {
  if (process.platform !== 'linux') return false;
  const abi = queryLandlockAbi();
  if (abi !== null) return abi >= LANDLOCK_ABI_SIGNAL_SCOPE;
  return linuxKernelAtLeast(6, 12);
}
