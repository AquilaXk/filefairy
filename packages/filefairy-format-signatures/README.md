# filefairy-format-signatures

Zero-dependency fail-closed magic-byte MIME sniffer, container signature rules (ZIP/OOXML/ODF/EPUB/HWPX, ISO BMFF `ftyp`, RIFF, EBML, OLE2/CFBF, PDF header offsets, JPEG XL, DjVu, DGN, PalmDB, Mach-O/ELF/PE executables), and extension-spoof detector.

Ships dual ESM and CommonJS entrypoints with TypeScript declarations. Requires Node.js 24 or newer.

## Install

```bash
npm install filefairy-format-signatures
```

## Usage

```ts
import {
  FileExtensionSpoofError,
  assertNotSpoofedFile,
  isFormatCompatibleWithMagicBytes,
  sniffMimeTypeFromMagicBytes,
} from 'filefairy-format-signatures';

const pngHeader = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const mime = sniffMimeTypeFromMagicBytes(pngHeader);
const isPng = isFormatCompatibleWithMagicBytes(pngHeader, 'png');

console.log({ mime, isPng });

try {
  // Rejects a PNG masquerading as a PDF (fail-closed).
  assertNotSpoofedFile(pngHeader, 'pdf', 'fake.pdf');
} catch (error) {
  if (error instanceof FileExtensionSpoofError) {
    console.error(error.refusalCode, error.message);
  }
}
```

## API

### Sniffing & Spoof Detection

- `sniffMimeTypeFromMagicBytes(buffer)`: returns the detected MIME type from initial magic bytes (or `undefined`)
- `isFormatCompatibleWithMagicBytes(buffer, declaredExtensionOrFormatId)`: returns `false` on spoofed formats or executable binaries (ELF, PE/MZ, Mach-O)
- `assertNotSpoofedFile(buffer, declaredExtensionOrFormatId, filename?)`: throws `FileExtensionSpoofError` on empty or mismatched payloads
- `FileExtensionSpoofError`: typed error with `refusalCode = 'spoofed_file'`

### Container & Format Rules

- `HEADER_WINDOW_BYTES` (`65536`), `startsWithBytes`, `sniffFixedSignature`, `sniffZipPackage`
- `sniffAacContainer`, `sniffFlacContainer`, `id3v2Payload`, `isAdtsFrameAt`, `isMpegAudioSync`
- `hasPdfHeader`, `pdfFromHeader`, `isJxl`, `isDgn`, `isDgnV7`, `isDgnV8`, `isBiffStream`, `isClearTextCgm`, `isLotusRelease3Bof`, `isMachO`
- `xmlRootElementName`, `gzippedXmlRootOf`, `isGzipFamilyCompatible`, `isPostScriptCompatible`
- `ownSignatureVerdict`, `signatureFormatOf`, `lacksOwnSignature`, `refusedWithoutSignature`

### OLE2 / CFBF & UTF-16LE Helpers

- `readCompoundFileRoot`, `readCompoundFileRootFrom`, `readCompoundFileRootFromAsync`
- `compoundFileVerdict`, `compoundFileVerdictFrom`, `compoundFileVerdictFromAsync`
- `isNonOfficeCompoundFile`, `isCompatibleWorksCompoundFile`
- `looksUcs16LittleEndian`, `isUtf16LeText`

## License

Apache-2.0
