import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_RATIO_FLOOR_BYTES,
  MAX_ENTRY_PATH_DEPTH,
  NativeRenameUnsupportedError,
  UnsafeArchiveError,
  acceptInternalHardLinks,
  archiveEntryNameError,
  assertCollisionPolicy,
  assertExclusionExact,
  assertNoFileDirectoryConflict,
  assertSafeArchiveListing,
  exceedsArchiveRatio,
  parse7zTechnicalListing,
  unpackedBytesCap,
  unpackedBytesCapError,
  type ArchiveExtractionLimits,
  type ListedArchiveEntry,
} from '../src/lib/conversions/archive-extraction-safety';
import { ArchiveEntryCollisionError } from '../src/lib/types';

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
