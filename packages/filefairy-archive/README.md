# filefairy-archive

In-process, fail-closed readers for rare and legacy archive formats:

- **ACE 1.0 / 2.0 (`.ace`)**: stored, LZ77, blocked (DELTA/EXE/SOUND/PIC), solid archives, Blowfish-CBC password decryption, SFX stub scanning
- **ALZ (`.alz`)**: stored, raw DEFLATE, ALZ-framed bzip2 block reassembly, ZipCrypto password decryption, CP949/UTF-8 names
- **SEA ARC (`.arc`)**: old 25-byte and 29-byte headers, RLE90, squeezed Huffman, crunched/squashed LZW, repeating-XOR password, Archimedes metadata
- **Classic HFS (`.hfs` / `.img` / `.dmg`)**: Mac OS Standard Master Directory Block, Catalog B-tree, Extents Overflow B-tree, Mac OS Roman decoding
- **RZIP (`.rz`)**: bounded long-distance match stream decoder
- **Stored RAR 4.x (`.rar`)**: zero-subprocess CRC-verified reader for uncompressed RAR 4.x entries

Every reader enforces path-traversal/absolute-path rejection, entry-count/uncompressed-size/compression-ratio bomb limits, CRC verification, and typed fail-closed errors.

Ships dual ESM and CommonJS entrypoints with TypeScript declarations. Requires Node.js 20 or newer.

## Install

```bash
npm install filefairy-archive
```

## Usage

```ts
import {
  ARCHIVE_SECURITY_LIMITS,
  extractAceArchive,
  extractAlzArchive,
  extractArcArchive,
  extractClassicHfsArchive,
  isAceArchive,
  isAlzArchive,
  isArcArchive,
  isClassicHfsBuffer,
  readArcArchive,
} from 'filefairy-archive';

export async function inspectAndExtract(buf: Buffer, password?: string) {
  const limits = { ...ARCHIVE_SECURITY_LIMITS, MAX_UNCOMPRESSED_SIZE: 64 * 1024 * 1024 };

  if (isAceArchive(buf)) {
    return extractAceArchive(buf, { password, limits });
  }
  if (isAlzArchive(buf)) {
    return extractAlzArchive(buf, { password, limits });
  }
  if (isArcArchive(buf)) {
    const header = readArcArchive(buf, limits);
    console.log(`ARC entries: ${header.entries.length}`);
    return extractArcArchive(buf, { password, limits });
  }
  if (isClassicHfsBuffer(buf)) {
    return extractClassicHfsArchive(buf, { limits }).files;
  }
  return [];
}
```

## API

### Archive Readers

- **ACE**: `isAceArchive`, `readAceArchive`, `extractAceArchive`
- **ALZ**: `isAlzArchive`, `readAlzArchive`, `extractAlzArchive`
- **ARC**: `isArcArchive`, `readArcArchive`, `extractArcArchive`
- **Classic HFS**: `isClassicHfsBuffer`, `isClassicHfsFile`, `readClassicHfsVolume`, `extractClassicHfsArchive`, `extractClassicHfsToDir`
- **RZIP**: `decompressRz`
- **Stored RAR 4.x**: `hasRar4Marker`, `readStoredRar4`

### Safety & Helpers

- `ARCHIVE_SECURITY_LIMITS` (`MAX_FILES: 50_000`, `MAX_UNCOMPRESSED_SIZE: 500 MiB`, `MAX_RATIO: 100`)
- `resolveArchiveEntryCollisions(files, policy?)` (`'rename' | 'overwrite' | 'error'`)
- `matchArchiveGlob(filePath, patterns?)`
- `canonicalArchivePath`, `canonicalEntryPath`, `safeCanonicalArchivePath`, `validateEntryPath`, `assertSafeArchiveEntryName`, `assertArchivePasswordSafe`

### Typed Errors

- `UnsafeArchiveError`, `UnreadableArchiveError`, `CorruptStreamError`, `DecompressionLimitError`
- `ArchivePasswordRequiredError`, `InvalidArchivePasswordError`, `UnsupportedArchiveMethodError`, `MissingVolumeError`, `ArchiveEntryCollisionError`

## License

Apache-2.0. See `NOTICE` for third-party permissive (BSD-2-Clause / MIT) attributions included in the ACE, ALZ, and ARC readers.
