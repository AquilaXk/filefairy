import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ARCHIVE_SECURITY_LIMITS, extractRarArchive, repairZipArchive } from '../src/lib/conversions/archive';
import * as sandboxLauncher from '../src/lib/security/sandbox-launcher';
import { buildStoredRar4 } from './helpers/rar4-stored';
import { expectNoHang } from './helpers/timing';

/**
 * The file count of the caller is held for every file unrar leaves on disk, not only for those the request selects: an extraction
 * that asks for one entry of a large archive reads, and counts, the directory the way it reads a full one. unrar is replaced by a
 * script that lists two names (so the listing passes) and writes `FILES_ON_DISK` files, which is what the walk of the directory has to
 * hold on its own: the names unrar lists are not the files it writes (parent directories, entries a listing does not show).
 */

const FILES_ON_DISK = 1_500;
const CALLER_LIMITS = { MAX_FILES: 1_000, MAX_UNCOMPRESSED_SIZE: 50 * 1024 * 1024, MAX_RATIO: 100_000 };

let workDir: string;
beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rar-count-limit-'));
  const script = path.join(workDir, 'unrar');
  fs.writeFileSync(
    script,
    `#!/bin/sh
if [ -f "${workDir}/link-denied-mode" ]; then
  case "$1" in
    lb) printf 'wanted.txt\\nlink.txt\\n' ;;
    x) echo wanted > wanted.txt; echo 'ERROR: Cannot create symbolic link link.txt' >&2; exit 2 ;;
  esac
  exit 0
fi
if [ -f "${workDir}/symlink-mode" ]; then
  case "$1" in
    lb) printf 'wanted.txt\\nlink.txt\\n' ;;
    x) echo wanted > wanted.txt; ln -s /etc/passwd link.txt || { echo 'Cannot create symbolic link link.txt' >&2; exit 2; } ;;
  esac
  exit 0
fi
case "$1" in
  lb) printf 'wanted.txt\\nother.txt\\n' ;;
  x) i=0; while [ $i -lt ${FILES_ON_DISK} ]; do echo "file $i" > "f$i.txt"; i=$((i+1)); done; echo wanted > wanted.txt ;;
esac
`,
    { mode: 0o755 }
  );
  process.env.UNRAR_PATH = script;
});
afterAll(() => {
  delete process.env.UNRAR_PATH;
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('the file count of an RAR extraction', () => {
  const rar = buildStoredRar4([{ name: 'wanted.txt', data: Buffer.from('wanted') }]);

  it('is held for the files on disk when the request selects one entry', async () => {
    await expect(extractRarArchive(rar, { limits: CALLER_LIMITS, entries: ['wanted.txt'] })).rejects.toThrow(/file count exceeds limit of 1000/);
  });

  it('is held for the files on disk when the request selects every entry', async () => {
    await expect(extractRarArchive(rar, { limits: CALLER_LIMITS })).rejects.toThrow(/file count exceeds limit of 1000/);
  });

  it('refuses the archive with the link sentence when unrar cannot write the link, instead of reading the stored entries', async () => {
    const marker = path.join(workDir, 'link-denied-mode');
    fs.writeFileSync(marker, '1');
    try {
      await expect(extractRarArchive(rar, { limits: CALLER_LIMITS })).rejects.toThrow(
        'Archive contains symbolic links, which are not permitted for security reasons'
      );
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });

  it('lets an extraction within the count return the selected entry', async () => {
    const files = await extractRarArchive(rar, { limits: { ...CALLER_LIMITS, MAX_FILES: 2_000 }, entries: ['wanted.txt'] });
    expect(files.map((file) => file.filename)).toEqual(['wanted.txt']);
  });

  // Where the sandbox may not make links (Landlock without MAKE_SYM on Linux) unrar fails to write it and exits with an error, which
  // refuses the archive with the same sentence; elsewhere the link is written and the walk of the directory refuses it.
  it('refuses an archive whose extraction writes a symbolic link', async () => {
    const marker = path.join(workDir, 'symlink-mode');
    fs.writeFileSync(marker, '1');
    try {
      await expect(extractRarArchive(rar, { limits: CALLER_LIMITS })).rejects.toThrow(
        'Archive contains symbolic links, which are not permitted for security reasons'
      );
    } finally {
      fs.rmSync(marker, { force: true });
    }
  });
});

describe('sandboxed async execution and AbortSignal for unrar and zip repair', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const rar = buildStoredRar4([{ name: 'wanted.txt', data: Buffer.from('wanted') }]);

  it('invokes unrar via launchSandboxedBinary with memoryLimitMb, maxFileSize, rlimits, and signal', async () => {
    const spy = vi.spyOn(sandboxLauncher, 'launchSandboxedBinary');
    const controller = new AbortController();

    const files = await extractRarArchive(rar, {
      limits: { ...CALLER_LIMITS, MAX_FILES: 2_000 },
      entries: ['wanted.txt'],
      signal: controller.signal,
    });
    expect(files.map((f) => f.filename)).toEqual(['wanted.txt']);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const [, , opts] of spy.mock.calls) {
      expect(opts?.networkIsolated).toBe(true);
      expect(opts?.memoryLimitMb).toBeGreaterThan(0);
      expect(opts?.maxFileSize).toBe(CALLER_LIMITS.MAX_UNCOMPRESSED_SIZE);
      expect(opts?.rlimits?.cpuSeconds).toBeGreaterThan(0);
      expect(opts?.rlimits?.coreBytes).toBe(0);
      expect(opts?.signal).toBe(controller.signal);
    }
  });

  it('aborts an in-flight unrar extraction cleanly via AbortSignal', async () => {
    const slowUnrar = path.join(workDir, 'slow-unrar');
    fs.writeFileSync(slowUnrar, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    const prevUnrar = process.env.UNRAR_PATH;
    process.env.UNRAR_PATH = slowUnrar;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('unrar cancelled')), 100);
    try {
      await expectNoHang('unrar AbortSignal cancellation', async () => {
        await expect(extractRarArchive(rar, { signal: controller.signal })).rejects.toThrow(/unrar cancelled|abort/i);
      });
    } finally {
      clearTimeout(timer);
      if (prevUnrar === undefined) delete process.env.UNRAR_PATH;
      else process.env.UNRAR_PATH = prevUnrar;
    }
  });

  it('invokes zip -FF repair via launchSandboxedBinary with resource limits and honors AbortSignal', async () => {
    const slowZip = path.join(workDir, 'slow-zip');
    fs.writeFileSync(slowZip, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    vi.stubEnv('ZIP_PATH', slowZip);
    const spy = vi.spyOn(sandboxLauncher, 'launchSandboxedBinary');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('zip repair cancelled')), 100);
    try {
      await expectNoHang('zip repair AbortSignal cancellation', async () => {
        await expect(repairZipArchive(Buffer.from('PK\x03\x04corrupt'), { signal: controller.signal })).rejects.toThrow(
          /zip repair cancelled|abort/i
        );
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const [, args, opts] = spy.mock.calls[0];
      expect(args).toContain('-FF');
      expect(opts?.networkIsolated).toBe(true);
      expect(opts?.memoryLimitMb).toBeGreaterThan(0);
      expect(opts?.maxFileSize).toBe(ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE);
      expect(opts?.rlimits?.cpuSeconds).toBeGreaterThan(0);
      expect(opts?.rlimits?.coreBytes).toBe(0);
      expect(opts?.signal).toBe(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  });
});

