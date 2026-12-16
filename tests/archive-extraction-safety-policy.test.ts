import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARCHIVE_RATIO_FLOOR_BYTES,
  MAX_ENTRY_FILTER_PATTERNS,
  MAX_ENTRY_FILTER_TOTAL_BYTES,
  MAX_ENTRY_PATH_DEPTH,
  NativeRenameUnsupportedError,
  UnopenableArchiveError,
  UnreadableArchiveError,
  UnsafeArchiveError,
  acceptInternalHardLinks,
  archiveEntryNameError,
  assertCollisionPolicy,
  assertEntryFilterSafe,
  assertExclusionExact,
  assertNoFileDirectoryConflict,
  assertSafeArchiveListing,
  exceedsArchiveRatio,
  extractArchiveContained,
  extractArchiveContainedSync,
  parse7zTechnicalListing,
  toArchiveFailure,
  unpackedBytesCap,
  unpackedBytesCapError,
  type ArchiveExtractionLimits,
  type ContainedExtractionRequest,
  type ListedArchiveEntry,
} from '../src/lib/conversions/archive-extraction-safety';
import {
  ArchiveEntryCollisionError,
  ArchivePasswordRequiredError,
  ConversionFailedError,
  InvalidArchivePasswordError,
  UnsupportedArchiveMethodError,
} from '../src/lib/types';
import {
  SandboxedBufferLimitError,
  SandboxedProcessError,
  type SandboxedExecutionOptions,
} from '../src/lib/security/process-sandbox';

type LaunchStandIn = (
  binary: string,
  args: string[],
  options: SandboxedExecutionOptions | undefined
) => Promise<{ stdout: Buffer }>;

type SyncExecStandIn = (file: string, args: readonly string[], options: Record<string, unknown>) => Buffer;

const sandboxHarness = vi.hoisted(() => ({
  launchCalls: [] as Array<{ binary: string; args: string[]; options: SandboxedExecutionOptions | undefined }>,
  launchImpl: null as LaunchStandIn | null,
  resolveCalls: [] as Array<{ binary: string; args: string[]; options: unknown }>,
  sanitizeCalls: [] as Array<{
    customEnv: Record<string, string>;
    networkIsolated: boolean;
    workDir: string | null | undefined;
  }>,
  syncExecCalls: [] as Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }>,
  syncExecImpl: null as SyncExecStandIn | null,
}));

vi.mock('../src/lib/security/sandbox-launcher', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/security/sandbox-launcher')>();
  return {
    ...original,
    launchSandboxedBinary: vi.fn(async (binary: string, args: string[], options?: SandboxedExecutionOptions) => {
      sandboxHarness.launchCalls.push({ binary, args: [...args], options });
      if (sandboxHarness.launchImpl === null) throw new Error('launchSandboxedBinary stand-in is not configured');
      return sandboxHarness.launchImpl(binary, args, options);
    }),
  };
});

vi.mock('../src/lib/security/process-sandbox', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/security/process-sandbox')>();
  return {
    ...original,
    resolveSandboxedCommand: vi.fn(
      (
        binaryPath: string,
        args: string[],
        options?: Parameters<typeof original.resolveSandboxedCommand>[2]
      ) => {
        sandboxHarness.resolveCalls.push({ binary: binaryPath, args: [...args], options });
        return original.resolveSandboxedCommand(binaryPath, args, options);
      }
    ),
    getSanitizedEnvironment: vi.fn(
      (customEnv: Record<string, string> = {}, networkIsolated = true, workDir?: string | null) => {
        sandboxHarness.sanitizeCalls.push({ customEnv, networkIsolated, workDir });
        return original.getSanitizedEnvironment(customEnv, networkIsolated, workDir);
      }
    ),
    execFileSyncConfined: vi.fn((file: string, args: readonly string[], options: Record<string, unknown>) => {
      sandboxHarness.syncExecCalls.push({ file, args: [...args], options });
      if (sandboxHarness.syncExecImpl === null) throw new Error('execFileSyncConfined stand-in is not configured');
      return sandboxHarness.syncExecImpl(file, args, options);
    }),
  };
});

const LIMITS: ArchiveExtractionLimits = {
  MAX_FILES: 10,
  MAX_UNCOMPRESSED_SIZE: 100 * 1024 * 1024,
  MAX_RATIO: 100,
};

function makeEntry(overrides: Partial<ListedArchiveEntry> = {}): ListedArchiveEntry {
  return {
    path: 'doc.txt',
    isDirectory: false,
    sizeBytes: 128,
    linkKind: null,
    isSpecial: false,
    ...overrides,
  };
}

describe('archive extraction safety pure-JS policy guards', () => {
  it('enforces exact ratio floor, archive-size, and max-ratio boundaries', () => {
    expect(exceedsArchiveRatio(ARCHIVE_RATIO_FLOOR_BYTES, 1, 10)).toBe(false);
    expect(exceedsArchiveRatio(ARCHIVE_RATIO_FLOOR_BYTES + 1, 0, 10)).toBe(false);
    expect(exceedsArchiveRatio(64 * 1024 * 1024, 64 * 1024 * 1024 / 100, 100)).toBe(false);
    expect(exceedsArchiveRatio(64 * 1024 * 1024 + 1, 64 * 1024 * 1024 / 100, 100)).toBe(true);
    expect(exceedsArchiveRatio(ARCHIVE_RATIO_FLOOR_BYTES + 1, 1024, 100)).toBe(true);
  });

  it('computes unpackedBytesCap and distinguishes compression-ratio vs uncompressed-size errors at exact boundary', () => {
    expect(unpackedBytesCap(1024, LIMITS)).toBe(ARCHIVE_RATIO_FLOOR_BYTES);
    expect(unpackedBytesCapError(1024, LIMITS).reason).toBe('compression-ratio');

    // Exact equality: archiveBytes * MAX_RATIO === MAX_UNCOMPRESSED_SIZE -> size error, not ratio error.
    const exactBoundaryBytes = LIMITS.MAX_UNCOMPRESSED_SIZE / LIMITS.MAX_RATIO;
    expect(unpackedBytesCap(exactBoundaryBytes, LIMITS)).toBe(LIMITS.MAX_UNCOMPRESSED_SIZE);
    expect(unpackedBytesCapError(exactBoundaryBytes, LIMITS).reason).toBe('uncompressed-size');
    expect(unpackedBytesCapError(exactBoundaryBytes - 1, LIMITS).reason).toBe('compression-ratio');
  });

  it('classifies Unix symbolic, hex, and Windows attribute tokens and parses 7z -slt listings strictly', () => {
    const listing = [
      'Path = dir',
      'Folder = +',
      'Size = 0',
      'Attributes = drwxr-xr-x',
      '',
      'Path = sym.txt',
      'Size = 0',
      'Attributes = lrwxrwxrwx',
      'Symbolic Link = /etc/passwd',
      '',
      'Path = dev0',
      'Size = 0',
      'Mode = crw-r--r--',
      '',
      'Path = hex-link',
      'Size = 0',
      'Attributes = A1FF0000',
      '',
      'Path = hex-dir',
      'Size = 0',
      'Attributes = 41ED0000',
      '',
      'Path = hex-fifo',
      'Size = 0',
      'Attributes = 11B60000',
      '',
      'Path = win-dir',
      'Size = 0',
      'Attributes = D',
      '',
      'Path = win-reparse',
      'Size = 0',
      'Attributes = L',
      '',
      'Path = hard.txt',
      'Size = 10',
      'Hard Link = target.txt',
      'Split After = +',
      'Split Before = +',
      'Alternate Stream = +',
      'Method = LZMA2',
      '',
      'Path = target.txt',
      'Size = 10',
      'Attributes = A',
    ].join('\n');

    const entries = parse7zTechnicalListing(listing);
    expect(entries).toHaveLength(10);
    expect(entries[0]).toMatchObject({ path: 'dir', isDirectory: true, linkKind: null, isSpecial: false });
    expect(entries[1]).toMatchObject({ path: 'sym.txt', linkKind: 'symlink', linkTarget: '/etc/passwd' });
    expect(entries[2]).toMatchObject({ path: 'dev0', isSpecial: true, linkKind: null });
    expect(entries[3]).toMatchObject({ path: 'hex-link', linkKind: 'symlink', isDirectory: false, isSpecial: false });
    expect(entries[4]).toMatchObject({ path: 'hex-dir', isDirectory: true, linkKind: null, isSpecial: false });
    expect(entries[5]).toMatchObject({ path: 'hex-fifo', isSpecial: true, isDirectory: false, linkKind: null });
    expect(entries[6]).toMatchObject({ path: 'win-dir', isDirectory: true, linkKind: null });
    expect(entries[7]).toMatchObject({ path: 'win-reparse', linkKind: 'symlink', isDirectory: false });
    expect(entries[8]).toMatchObject({
      path: 'hard.txt',
      linkKind: 'hardlink',
      linkTarget: 'target.txt',
      splitAfter: true,
      splitBefore: true,
      alternateStream: true,
      method: 'LZMA2',
    });
    expect(entries[9]).toMatchObject({ path: 'target.txt', isDirectory: false, linkKind: null, sizeBytes: 10 });

    // Single-stream wrapper payload without Path accepts payloadName; multiple blocks without Path fail closed.
    const wrapper = parse7zTechnicalListing('Size = 42\nMethod = GZip\n', { payloadName: 'payload.bin' });
    expect(wrapper).toEqual([
      {
        path: 'payload.bin',
        isDirectory: false,
        sizeBytes: 42,
        linkKind: null,
        isSpecial: false,
        method: 'GZip',
        wrapperPayload: true,
      },
    ]);
    expect(() => parse7zTechnicalListing('Size = 42\n')).toThrow(UnsafeArchiveError);
    expect(() => parse7zTechnicalListing('Size = 1\n\nSize = 2\n', { payloadName: 'a' })).toThrow(UnsafeArchiveError);
    expect(() => parse7zTechnicalListing('not a valid field line')).toThrow(UnsafeArchiveError);
    expect(() => parse7zTechnicalListing('BogusKey = 1')).toThrow(UnsafeArchiveError);
    expect(() => parse7zTechnicalListing('Path = a\nPath = b\n')).toThrow(UnsafeArchiveError);
  });

  it('promotes only internal hardlinks targeting regular files in the same archive', () => {
    const entries: ListedArchiveEntry[] = [
      makeEntry({ path: 'dir/file.txt', sizeBytes: 5 }),
      makeEntry({ path: 'dir', isDirectory: true, sizeBytes: 0 }),
      makeEntry({ path: 'good-link.txt', linkKind: 'hardlink', linkTarget: './dir/file.txt', sizeBytes: 0 }),
      makeEntry({ path: 'escape-link.txt', linkKind: 'hardlink', linkTarget: '../outside.txt', sizeBytes: 0 }),
      makeEntry({ path: 'missing-link.txt', linkKind: 'hardlink', linkTarget: 'absent.txt', sizeBytes: 0 }),
      makeEntry({ path: 'dir-link.txt', linkKind: 'hardlink', linkTarget: 'dir', sizeBytes: 0 }),
      makeEntry({ path: 'sym.txt', linkKind: 'symlink', linkTarget: 'dir/file.txt', sizeBytes: 0 }),
    ];

    const resolved = acceptInternalHardLinks(entries);
    expect(resolved[2].linkKind).toBeNull();
    expect(resolved[2].linkTarget).toBeUndefined();
    expect(resolved[3].linkKind).toBe('hardlink');
    expect(resolved[4].linkKind).toBe('hardlink');
    expect(resolved[5].linkKind).toBe('hardlink');
    expect(resolved[6].linkKind).toBe('symlink');
  });

  it('validates entry names, depth, listing caps, link policies, conflicts, and collision policies', () => {
    expect(archiveEntryNameError('plain/file.txt')).toBeNull();
    expect(archiveEntryNameError('')?.reason).toBe('invalid-entry-name');
    expect(archiveEntryNameError('bad\u0000name')?.reason).toBe('invalid-entry-name');
    expect(archiveEntryNameError('/etc/passwd')?.reason).toBe('absolute-path');
    expect(archiveEntryNameError('C:\\temp\\a.txt')?.reason).toBe('absolute-path');
    expect(archiveEntryNameError('./C:/temp/a.txt')?.reason).toBe('absolute-path');
    expect(archiveEntryNameError('a/../b')?.reason).toBe('path-traversal');
    expect(archiveEntryNameError('\uff0e\uff0e/escape')?.reason).toBe('path-traversal');

    const exactDepth = Array.from({ length: MAX_ENTRY_PATH_DEPTH }, (_, i) => `d${i}`).join('/');
    expect(archiveEntryNameError(exactDepth)).toBeNull();
    expect(archiveEntryNameError(`${exactDepth}/extra`)?.reason).toBe('path-depth');

    // Listing policy boundaries.
    const okEntries = Array.from({ length: LIMITS.MAX_FILES }, (_, i) => makeEntry({ path: `f${i}.txt`, sizeBytes: 10 }));
    expect(assertSafeArchiveListing(okEntries, 100, LIMITS)).toEqual({
      entryCount: LIMITS.MAX_FILES,
      totalBytes: LIMITS.MAX_FILES * 10,
      skippedLinks: [],
    });
    expect(() =>
      assertSafeArchiveListing([...okEntries, makeEntry({ path: 'extra.txt' })], 100, LIMITS)
    ).toThrow(/file count/);

    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'huge.bin', sizeBytes: LIMITS.MAX_UNCOMPRESSED_SIZE + 1 })], 100, LIMITS)
    ).toThrow(/uncompressed size/);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'bomb.bin', sizeBytes: 50 * 1024 * 1024 })], 1024, LIMITS)
    ).toThrow(/compression ratio/);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'sym', linkKind: 'symlink' })], 100, LIMITS)
    ).toThrow(/symbolic or hard link/);
    expect(
      assertSafeArchiveListing([makeEntry({ path: 'sym', linkKind: 'symlink', sizeBytes: 0 })], 100, LIMITS, {
        skipLinks: true,
      }).skippedLinks
    ).toEqual(['sym']);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'sym*', linkKind: 'symlink' })], 100, LIMITS, { skipLinks: true })
    ).toThrow(/wildcard/);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'dev', isSpecial: true })], 100, LIMITS)
    ).toThrow(/device, FIFO or socket/);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'dir/', isDirectory: false })], 100, LIMITS)
    ).toThrow(/path separator/);
    expect(() =>
      assertSafeArchiveListing([makeEntry({ path: 'dir', isDirectory: true, sizeBytes: 4 })], 100, LIMITS)
    ).toThrow(/directory entry declares file data/);

    // File/directory conflicts and collision policies.
    expect(() =>
      assertNoFileDirectoryConflict([makeEntry({ path: 'a' }), makeEntry({ path: 'a/b.txt' })])
    ).toThrow(/both as a file and as a directory/);

    const dupes = [makeEntry({ path: 'dup.txt' }), makeEntry({ path: './dup.txt' })];
    expect(() => assertCollisionPolicy(dupes, 'overwrite')).not.toThrow();
    expect(() => assertCollisionPolicy(dupes, 'error')).toThrow(ArchiveEntryCollisionError);
    expect(() => assertCollisionPolicy(dupes, 'rename')).toThrow(NativeRenameUnsupportedError);

    // Exact exclusion check.
    const full = [makeEntry({ path: 'a.txt' }), makeEntry({ path: 'l', linkKind: 'symlink' })];
    expect(() => assertExclusionExact(full, [makeEntry({ path: 'a.txt' })])).not.toThrow();
    expect(() => assertExclusionExact(full, [])).toThrow(UnsafeArchiveError);
  });
});

describe('assertEntryFilterSafe boundaries', () => {
  it('accepts no filters and exactly the pattern-count limit, and rejects one more', () => {
    expect(() => assertEntryFilterSafe(undefined)).not.toThrow();
    const atLimit = Array.from({ length: MAX_ENTRY_FILTER_PATTERNS }, () => 'a');
    expect(() => assertEntryFilterSafe(atLimit)).not.toThrow();
    expect(() => assertEntryFilterSafe([...atLimit, 'b'])).toThrow(UnsafeArchiveError);
  });

  it('rejects empty patterns and patterns carrying NUL or line breaks', () => {
    for (const pattern of ['', 'bad\u0000pattern', 'bad\npattern', 'bad\rpattern']) {
      let error: unknown;
      try {
        assertEntryFilterSafe([pattern]);
      } catch (caught) {
        error = caught;
      }
      expect(error, `pattern ${JSON.stringify(pattern)} must be refused`).toBeInstanceOf(UnsafeArchiveError);
      expect((error as UnsafeArchiveError).reason).toBe('invalid-entry-filter');
    }
  });

  it('accepts exactly the total-byte limit and rejects one more byte', () => {
    const atLimit = 'a'.repeat(MAX_ENTRY_FILTER_TOTAL_BYTES);
    expect(() => assertEntryFilterSafe([atLimit])).not.toThrow();
    expect(() => assertEntryFilterSafe([`${atLimit}a`])).toThrow(UnsafeArchiveError);
  });
});

describe('toArchiveFailure classification', () => {
  const LABEL = 'ZIP archive';

  it('passes policy and collision errors through unchanged, including status-bearing conversion errors', () => {
    const plain = new ConversionFailedError('policy refusal');
    const required = new ArchivePasswordRequiredError('password required');
    const collision = new ArchiveEntryCollisionError('dup.txt');

    expect(toArchiveFailure(plain, LABEL, 'list', LIMITS, false)).toBe(plain);
    expect(toArchiveFailure(required, LABEL, 'list', LIMITS, false)).toBe(required);
    expect(toArchiveFailure(collision, LABEL, 'list', LIMITS, false)).toBe(collision);
  });

  it('returns an unknown error unchanged and treats only numeric statuses as process exits', () => {
    const unknown = new Error('unexpected failure');
    expect(toArchiveFailure(unknown, LABEL, 'list', LIMITS, false)).toBe(unknown);

    const exited = Object.assign(new Error('7z exited'), { status: 7, stderr: 'ERROR: something failed\n', stdout: '' });
    const refusal = toArchiveFailure(exited, LABEL, 'list', LIMITS, false);
    expect(refusal).toBeInstanceOf(UnopenableArchiveError);
    expect((refusal as Error).message).toContain('exit code 7');
  });

  it('maps buffer-limit failures to entry-count for listing and uncompressed-size for extraction', () => {
    const listFailure = toArchiveFailure(new SandboxedBufferLimitError(1024), LABEL, 'list', LIMITS, false);
    expect(listFailure).toBeInstanceOf(UnsafeArchiveError);
    expect((listFailure as UnsafeArchiveError).reason).toBe('entry-count');

    const extractFailure = toArchiveFailure(new SandboxedBufferLimitError(1024), LABEL, 'extract', LIMITS, false);
    expect(extractFailure).toBeInstanceOf(UnsafeArchiveError);
    expect((extractFailure as UnsafeArchiveError).reason).toBe('uncompressed-size');
  });

  it('maps process failures and recognizes ENOBUFS and SIGXFSZ as output-buffer limits', () => {
    const processFailure = toArchiveFailure(new SandboxedProcessError('7z failed', 9, ''), LABEL, 'extract', LIMITS, false);
    expect(processFailure).toBeInstanceOf(UnopenableArchiveError);
    expect((processFailure as Error).message).toContain('exit code 9');

    const enobufs = Object.assign(new Error('spawn ENOBUFS'), { code: 'ENOBUFS' });
    const enobufsFailure = toArchiveFailure(enobufs, LABEL, 'list', LIMITS, false);
    expect(enobufsFailure).toBeInstanceOf(UnsafeArchiveError);
    expect((enobufsFailure as UnsafeArchiveError).reason).toBe('entry-count');

    const sigxfsz = Object.assign(new Error('write failed'), { signal: 'SIGXFSZ' });
    const sigxfszFailure = toArchiveFailure(sigxfsz, LABEL, 'extract', LIMITS, false);
    expect(sigxfszFailure).toBeInstanceOf(UnsafeArchiveError);
    expect((sigxfszFailure as UnsafeArchiveError).reason).toBe('uncompressed-size');
  });

  it('distinguishes invalid credentials from a required password and the password-prompt abort', () => {
    const wrongPassword = new SandboxedProcessError('7z failed', 2, 'ERROR: Wrong password : secret.txt\n');
    const invalid = toArchiveFailure(wrongPassword, LABEL, 'extract', LIMITS, true);
    expect(invalid).toBeInstanceOf(InvalidArchivePasswordError);
    expect((invalid as Error).message).toBe(`Invalid password for encrypted ${LABEL}.`);

    const required = toArchiveFailure(wrongPassword, LABEL, 'extract', LIMITS, false);
    expect(required).toBeInstanceOf(ArchivePasswordRequiredError);
    expect((required as Error).message).toContain('password protected');

    const promptAbort = new SandboxedProcessError('7z failed', 255, 'Break signaled\n');
    const promptWithoutPassword = toArchiveFailure(promptAbort, LABEL, 'extract', LIMITS, false);
    expect(promptWithoutPassword).toBeInstanceOf(ArchivePasswordRequiredError);

    const promptWithPassword = toArchiveFailure(promptAbort, LABEL, 'extract', LIMITS, true);
    expect(promptWithPassword).toBeInstanceOf(UnopenableArchiveError);

    const genericFailure = new SandboxedProcessError('7z failed', 2, 'plain tool failure\n');
    const genericWithoutPassword = toArchiveFailure(genericFailure, LABEL, 'extract', LIMITS, false);
    expect(genericWithoutPassword).toBeInstanceOf(UnopenableArchiveError);
  });

  it('reports a missing later volume only for a listing failure', () => {
    const printed = 'Path = part.bin\nSize = 10\nSplit After = +\n';
    const failed = new SandboxedProcessError('7z failed', 2, '', null, printed);
    const context = { archivePath: path.join(os.tmpdir(), 'set.part1.rar') };

    const listFailure = toArchiveFailure(failed, 'RAR archive', 'list', LIMITS, false, context);
    expect(listFailure).toBeInstanceOf(UnreadableArchiveError);
    expect(listFailure).not.toBeInstanceOf(UnopenableArchiveError);
    expect((listFailure as Error).message).toBe(
      'Could not read the archive: it is the first part of a multi-volume set and the other parts are not part of the upload; upload all parts together as one archive.'
    );

    const extractFailure = toArchiveFailure(failed, 'RAR archive', 'extract', LIMITS, false, context);
    expect(extractFailure).toBeInstanceOf(UnopenableArchiveError);
    expect((extractFailure as Error).message).toBe(
      'Could not read the archive: 7-Zip rejected the RAR archive as malformed or unsupported (exit code 2).'
    );
  });

  it('reports a damaged entry from the tool stderr instead of a generic refusal', () => {
    const damaged = new SandboxedProcessError('7z failed', 2, 'ERROR: Data Error : broken.bin\n');
    const refusal = toArchiveFailure(damaged, LABEL, 'extract', LIMITS, false);
    expect(refusal).toBeInstanceOf(UnreadableArchiveError);
    expect((refusal as Error).message).toBe(
      "Could not read the archive: the data of 'broken.bin' is damaged (7-Zip reports a data error)."
    );
  });

  it('reports an unsupported method only for an entry named by the listing', () => {
    const failed = new SandboxedProcessError('7z failed', 2, 'ERROR: Unsupported Method : packed.bin\n');
    const listing = [makeEntry({ path: 'packed.bin', sizeBytes: 10, method: 'BZIP3' })];

    const unsupported = toArchiveFailure(failed, LABEL, 'extract', LIMITS, false, { archivePath: '/tmp/a.zip', listing });
    expect(unsupported).toBeInstanceOf(UnsupportedArchiveMethodError);
    expect((unsupported as Error).message).toBe(
      "Could not read the archive: the data of 'packed.bin' uses the compression method BZIP3, which this 7-Zip build does not decode."
    );

    const unknownEntry = toArchiveFailure(failed, LABEL, 'extract', LIMITS, false, {
      archivePath: '/tmp/a.zip',
      listing: [makeEntry({ path: 'other.bin', sizeBytes: 10, method: 'BZIP3' })],
    });
    expect(unknownEntry).toBeInstanceOf(UnopenableArchiveError);
    expect((unknownEntry as Error).message).toBe(
      'Could not read the archive: 7-Zip rejected the ZIP archive as malformed or unsupported (exit code 2).'
    );
  });
});

describe('archive extraction safety entry points against sandbox stand-ins', () => {
  let workDir: string;

  beforeEach(() => {
    sandboxHarness.launchCalls.length = 0;
    sandboxHarness.resolveCalls.length = 0;
    sandboxHarness.sanitizeCalls.length = 0;
    sandboxHarness.syncExecCalls.length = 0;
    sandboxHarness.launchImpl = null;
    sandboxHarness.syncExecImpl = null;
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-safety-mutation-'));
  });

  afterEach(() => {
    sandboxHarness.launchImpl = null;
    sandboxHarness.syncExecImpl = null;
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function requestFor(archiveName: string): ContainedExtractionRequest {
    const archivePath = path.join(workDir, archiveName);
    const extractDir = path.join(workDir, 'out');
    fs.writeFileSync(archivePath, 'x');
    fs.mkdirSync(extractDir);
    return {
      p7zBin: '/usr/bin/7z',
      archivePath,
      extractDir,
      cwd: workDir,
      timeoutMs: 1000,
      maxBuffer: 1024 * 1024,
      limits: LIMITS,
      label: 'ZIP archive',
    };
  }

  it('names the payload of a dotfile wrapper from its basename, not an empty name', async () => {
    const request = requestFor('.bin');
    sandboxHarness.launchImpl = async (_binary, args) => {
      if (args[0] === 'l') return { stdout: Buffer.from('Size = 42\nMethod = GZip\n') };
      fs.writeFileSync(path.join(request.extractDir, '.bin~'), 'payload');
      return { stdout: Buffer.alloc(0) };
    };

    const tree = await extractArchiveContained(request);
    expect(tree.files.map((entry) => entry.relPath)).toEqual(['.bin~']);
  });

  it('isolates the async listing run and does not auto-start the sandbox helper', async () => {
    const request = requestFor('archive.zip');
    sandboxHarness.launchImpl = async (_binary, args) => {
      if (args[0] === 'l') return { stdout: Buffer.from('Path = a.txt\nSize = 1\n') };
      return { stdout: Buffer.alloc(0) };
    };

    const tree = await extractArchiveContained(request);
    expect(tree.files).toEqual([]);
    expect(sandboxHarness.launchCalls).toHaveLength(2);
    expect(sandboxHarness.launchCalls[0].options).toMatchObject({
      networkIsolated: true,
      autoStart: false,
      expectedOutputBytes: 4096,
    });
  });

  it('isolates the sync listing command and passes a network-isolated environment', () => {
    const request = requestFor('archive.zip');
    sandboxHarness.syncExecImpl = (_file, args) =>
      args[0] === 'l' ? Buffer.from('Path = a.txt\nSize = 1\n') : Buffer.alloc(0);

    const tree = extractArchiveContainedSync(request);
    expect(tree.files).toEqual([]);
    expect(sandboxHarness.resolveCalls).toHaveLength(2);
    expect(sandboxHarness.resolveCalls[0].options).toMatchObject({
      networkIsolated: true,
      workDir: request.cwd,
      writeDirs: [request.extractDir],
      readDirs: [request.archivePath],
    });
    expect(sandboxHarness.sanitizeCalls).toHaveLength(2);
    expect(sandboxHarness.sanitizeCalls[0]).toEqual({
      customEnv: {},
      networkIsolated: true,
      workDir: request.cwd,
    });
    expect(sandboxHarness.syncExecCalls[0].options.env).toMatchObject({
      HTTP_PROXY: 'http://127.0.0.1:0',
      HTTPS_PROXY: 'http://127.0.0.1:0',
      ALL_PROXY: 'socks5://127.0.0.1:0',
    });
  });
});
