import fs from 'node:fs';
import { ZipArchive, type ZipArchiveLike, type ZipEntryLike } from '../lib/archive/zip-archive';
import sharp from 'sharp';
import { assertBmpHeaderWithinLimit, isBmp, isDib } from '../lib/conversions/bmp';
import { InflateBudget } from '../lib/conversions/bounded-inflate';
import { assertEmbeddableImageWithinLimit, assertInputPixels, isPngOrJpeg, rethrowInputPixelLimit } from '../lib/conversions/image-input-limits';
import { assertOpenDocumentGraphic, xlsHasFilePass } from '../lib/conversions/office';
import { isEncryptedWordDocument } from '../lib/conversions/office/doc-reader';
import { maxDocumentMediaBytes } from '../lib/conversions/office/media-limits';
import { CFBF_MAX_FILE_BYTES, readCompoundFileRootFrom, type ByteSource } from '../lib/compound-file-kind';
import { officeReadingFormat } from '../lib/conversions/office/office-suite-sources';
import { stripOfficeMacros } from '../lib/conversions/office-macro-strip';
import { ZIP_LOCAL_HEADER_SIGNATURE, assertPackageEntryCount, startsWithBytes } from '../lib/conversions/package-access';
import { MAX_ZIP_MEDIA_BYTES, readZipEntryBytes, scanZipEntry } from '../lib/conversions/zip-entry-reader';
import { CFBF_MAGIC, sniffFixedSignature } from 'filefairy-format-signatures';
import { getMaxInMemoryBytes } from '../lib/storage/errors';
import { CompoundFileStructureError, ConversionFailedError, PayloadLimitError } from '../lib/types';
import type { WorkerVfsPayload } from './worker-types';

/**
 * What the worker proves about an office input before LibreOffice starts, and the form it is handed over in: a macro-enabled
 * package without its macros, a drawing that is an OpenDocument drawing package; and, once LibreOffice could not load a legacy
 * binary workbook or document, whether the file is encrypted.
 */

const DRAWING_SOURCES: ReadonlySet<string> = new Set(['odg', 'odd']);
const OFFICE_MEDIA_PREFIXES = ['word/media/', 'ppt/media/', 'xl/media/', 'pictures/', 'data/', 'thumbnails/', 'media/'];
const OFFICE_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.tif', '.tiff', '.bmp', '.dib'];

function isOfficeMediaEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    OFFICE_MEDIA_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    OFFICE_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))
  );
}
/** Whether the first bytes of the input are those of a ZIP local file header; a file that is not there is not one. */
function isZipPackage(input: Buffer | WorkerVfsPayload): boolean {
  if (Buffer.isBuffer(input)) return startsWithBytes(input, ZIP_LOCAL_HEADER_SIGNATURE);
  if (input.inputBuffer) return startsWithBytes(input.inputBuffer, ZIP_LOCAL_HEADER_SIGNATURE);
  if (input.inputPath === undefined) return false;
  let descriptor: number;
  try {
    descriptor = fs.openSync(input.inputPath, 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(ZIP_LOCAL_HEADER_SIGNATURE.length);
    return fs.readSync(descriptor, head, 0, head.length, 0) === head.length && startsWithBytes(head, ZIP_LOCAL_HEADER_SIGNATURE);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * The bytes of the ZIP package the office suite is about to open, or undefined when the input is no ZIP package (a legacy binary document,
 * text, a file that is not there), which holds none of what is searched for. A package is read whole to be searched, so one larger than a
 * job holds in memory is refused as a payload past a limit (HTTP 413): handing it over unread would skip the removal of its macros and the
 * pixel limit of its pictures.
 */
function zipPackageBytes(input: Buffer | WorkerVfsPayload): Buffer | undefined {
  if (isMissingFile(input) || !isZipPackage(input)) return undefined;
  const limit = getMaxInMemoryBytes();
  const buffer = boundedInput(input, limit);
  if (buffer === undefined) {
    throw new PayloadLimitError(`The document is a package larger than the ${limit} bytes that are checked for macros and oversized pictures before the office suite opens it.`);
  }
  return buffer;
}

/**
 * The input the office suite is handed: the document without the macros it holds, whatever its format is called. A package is searched by
 * content (`stripOfficeMacros`): a `.docx` with a `vbaProject.bin` and an `.odt` with a Basic library lose them as a `.docm` does, and a
 * macro-enabled main part becomes the plain one of its own kind (a template stays a template). What is handed over is the very input when
 * there is nothing to remove; otherwise the package in memory, in the form of the input (a payload keeps its output path).
 */
export async function officeInputWithoutMacros(input: Buffer | WorkerVfsPayload): Promise<Buffer | WorkerVfsPayload> {
  const buffer = zipPackageBytes(input);
  if (buffer === undefined) return input;
  const stripped = await stripOfficeMacros(buffer);
  if (stripped.buffer === buffer) return input;
  return Buffer.isBuffer(input) ? stripped.buffer : { ...input, inputPath: undefined, inputBuffer: stripped.buffer };
}
/**
 * The input as a buffer when it is held in memory, or is a file of at most `maxBytes` that exists; undefined for a larger or missing file,
 * which goes on to the office suite as it is.
 */
export function boundedInput(input: Buffer | WorkerVfsPayload, maxBytes: number): Buffer | undefined {
  if (Buffer.isBuffer(input)) return input;
  if (input.inputBuffer) return input.inputBuffer;
  if (input.inputPath === undefined) return undefined;
  // A missing input is a fault of the job, not a large file: statSync throws it as itself.
  return fs.statSync(input.inputPath).size > maxBytes ? undefined : fs.readFileSync(input.inputPath);
}

/** The input of a legacy binary Office document, read as far as the in-process readers of those formats read (`CFBF_MAX_FILE_BYTES`). */
export function legacyOfficeInput(input: Buffer | WorkerVfsPayload): Buffer | undefined {
  return boundedInput(input, CFBF_MAX_FILE_BYTES);
}

/** Whether the input is a file that is not there; the checks run after or before the office suite, which answers for a missing input. */
function isMissingFile(input: Buffer | WorkerVfsPayload): boolean {
  return !Buffer.isBuffer(input) && !input.inputBuffer && input.inputPath !== undefined && !fs.existsSync(input.inputPath);
}

/** The input of a package that is read whole before the office suite sees it: as large as a job holds in memory. */
function inputAsBuffer(input: Buffer | WorkerVfsPayload): Buffer | undefined {
  return isMissingFile(input) ? undefined : boundedInput(input, getMaxInMemoryBytes());
}

/** Proves, before LibreOffice starts, that a drawing is an OpenDocument drawing package. */
export async function assertDrawingPackage(input: Buffer | WorkerVfsPayload, src: string): Promise<void> {
  if (!DRAWING_SOURCES.has(src)) return;
  const buffer = inputAsBuffer(input);
  if (buffer) await assertOpenDocumentGraphic(buffer, src);
}

/** Bytes at the start of a part that tell a picture from other data. */
const IMAGE_SIGNATURE_BYTES = 16;
const RIFF_FORM_OFFSET = 8;
const FTYP_BRAND_OFFSET = 8;
const FTYP_BOX_OFFSET = 4;
/** Brands of the ISO base media file format that hold a still picture (AVIF, HEIC and HEIF). */
const STILL_PICTURE_BRANDS: ReadonlySet<string> = new Set(['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1', 'msf1']);

/** Whether the first bytes of a part are those of a raster picture the office suite decodes whatever the part is called. */
function startsLikeRasterPicture(head: Buffer): boolean {
  if (sniffFixedSignature(head)?.startsWith('image/') === true) return true;
  if (isBmp(head)) return true;
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', RIFF_FORM_OFFSET, RIFF_FORM_OFFSET + 4) === 'WEBP') return true;
  return head.toString('latin1', FTYP_BOX_OFFSET, FTYP_BOX_OFFSET + 4) === 'ftyp' && STILL_PICTURE_BRANDS.has(head.toString('latin1', FTYP_BRAND_OFFSET, FTYP_BRAND_OFFSET + 4));
}

const HEAD_READ_DONE = new Error('head read');

/** The first bytes of a part, read without inflating the rest of it. */
async function headOf(entry: ZipEntryLike): Promise<Buffer> {
  let head = Buffer.alloc(0);
  try {
    await scanZipEntry(entry, (chunk) => {
      head = Buffer.from(chunk.subarray(0, IMAGE_SIGNATURE_BYTES));
      throw HEAD_READ_DONE;
    }, { maxBytes: MAX_ZIP_MEDIA_BYTES });
  } catch (error) {
    if (error !== HEAD_READ_DONE) throw error;
  }
  return head;
}

/**
 * Checks the pixels of every picture in an office package before the office suite decodes it. A picture is found by where it lies and what it
 * is called (`isOfficeMediaEntry`) and, for any other part, by its first bytes: a relationship names a part, and the suite decodes it as the
 * picture it is, whatever the part is called. A package that cannot be read is refused (400) and one with too many entries is refused (413):
 * the suite opens what this reader cannot, so a package left unread would reach it unchecked.
 * @throws InputPixelLimitError and PayloadLimitError (413) for a picture past a limit, ConversionFailedError (400) for a package that cannot be read.
 */
/** An office package the picture check cannot read; the office route answers it as the damaged document it is. */
export class OfficePackageUnreadableError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'OfficePackageUnreadableError';
  }
}

export async function assertOfficeEmbeddedImagesWithinLimit(input: Buffer | WorkerVfsPayload): Promise<void> {
  const buffer = zipPackageBytes(input);
  if (!buffer) return;
  try {
    assertPackageEntryCount(buffer, 'office document', 'office package');
  } catch (err) {
    if (err instanceof ConversionFailedError && !(err instanceof PayloadLimitError)) throw new OfficePackageUnreadableError(err.message);
    throw err;
  }
  let zip: ZipArchiveLike;
  try {
    zip = await ZipArchive.loadAsync(buffer);
  } catch {
    throw new OfficePackageUnreadableError('The office document is not a valid package, so its pictures cannot be checked before the office suite opens it.');
  }
  const budget = new InflateBudget(maxDocumentMediaBytes());
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir || !(isOfficeMediaEntry(name) || startsLikeRasterPicture(await headOf(entry)))) continue;
    const bytes = await readZipEntryBytes(entry, { maxBytes: MAX_ZIP_MEDIA_BYTES, budget });
    const lowerName = name.toLowerCase();
    if (isBmp(bytes) || ((lowerName.endsWith('.dib') || lowerName.endsWith('.bmp')) && isDib(bytes))) {
      assertBmpHeaderWithinLimit(bytes);
      continue;
    }
    await assertEmbeddableImageWithinLimit(bytes);
    if (!isPngOrJpeg(bytes)) {
      try {
        const meta = await sharp(bytes, { limitInputPixels: false }).metadata();
        if (meta.width !== undefined && meta.height !== undefined) {
          assertInputPixels(meta.width, meta.height);
        }
      } catch (err) {
        rethrowInputPixelLimit(err);
      }
    }
  }
}

/**
 * Whether a legacy workbook (a FilePass record) or Word document (the encrypted flag of its file information block) is encrypted. LibreOffice
 * decrypts the workbooks that use the default password of the format and cannot load the others, and it reports those like a
 * damaged file, so this is asked after it failed. A file that is not held in memory, or is another format, is not judged.
 */
export function isEncryptedLegacyOffice(input: Buffer | WorkerVfsPayload, src: string): boolean {
  const reading = officeReadingFormat(src);
  if (reading !== 'xls' && reading !== 'doc') return false;
  // Asked after the suite failed: a file that is gone is not called encrypted, and the suite's own error stands.
  if (isMissingFile(input)) return false;
  const buffer = legacyOfficeInput(input);
  if (buffer === undefined) return false;
  return reading === 'xls' ? xlsHasFilePass(buffer) : isEncryptedWordDocument(buffer);
}

const LEGACY_COMPOUND_FORMATS: ReadonlySet<string> = new Set(['doc', 'xls', 'ppt']);

function withCompoundByteSource(input: Buffer | WorkerVfsPayload, check: (head: Buffer, readRange: ByteSource) => void): void {
  const inMemory = Buffer.isBuffer(input) ? input : input.inputBuffer;
  if (inMemory !== undefined) {
    check(inMemory.subarray(0, CFBF_MAGIC.length), (offset, length) =>
      offset >= inMemory.length ? Buffer.alloc(0) : inMemory.subarray(offset, Math.min(inMemory.length, offset + length))
    );
    return;
  }
  if (Buffer.isBuffer(input) || input.inputPath === undefined) return;
  let fd: number;
  try {
    fd = fs.openSync(input.inputPath, 'r');
  } catch {
    return;
  }
  try {
    const fileSize = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(CFBF_MAGIC.length, fileSize));
    const headBytes = head.length > 0 ? fs.readSync(fd, head, 0, head.length, 0) : 0;
    check(head.subarray(0, headBytes), (offset, length) => {
      if (offset >= fileSize || length <= 0) return Buffer.alloc(0);
      const count = Math.min(length, fileSize - offset);
      const slice = Buffer.allocUnsafe(count);
      const read = fs.readSync(fd, slice, 0, count, offset);
      return slice.subarray(0, read);
    });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Refuses an OLE2 compound file (`.doc`, `.xls`, `.ppt` and their templates) whose FAT or directory structure is
 * destroyed before handing it to LibreOffice, which otherwise falls back to loading the corrupted binary as text/HTML
 * and can hang or emit raw container bytes (`gd-948342.doc`). Non-compound files (Word 5 Mac, RTF/HTML under `.doc`)
 * pass through untouched.
 *
 * A file whose first directory sector lies past its end (`gd-597001.xls`: 598,016 bytes, header FAT at sector 32,965 and directory at
 * sector 33,225, a cut-off copy of a file of about 17 MB) is refused for the same reason. The source here is the whole file, so a root
 * that cannot be read is a directory the file does not hold. Apache POI refuses it: `POIFSFileSystem.readCoreContents` reads every FAT
 * sector, extension sector and then the property table through `getBlockAt`, which throws "Block N not found" for a sector the data
 * source does not hold (`poifs/filesystem/POIFSFileSystem.java` lines 391-480, `poifs/nio/ByteArrayBackedDataSource.java` line 48,
 * apache/poi trunk c94ee8ad, 2026-11-21). xlrd refuses it too (`compdoc.py` lines 143-201, python-excel/xlrd d8302dc: "MSAT extension:
 * accessing sector N but only M in file"). The office suite's storage cannot open it: `StgIo::SetupStreams` sets
 * `SVSTREAM_FILEFORMAT_ERROR` when `StgDirStrm` yields no root entry (`sot/source/sdstor/stgio.cxx` lines 81-117,
 * LibreOffice/core 6ca1666c), the type detection then finds no Office storage, and the file is imported as text.
 */
export function assertLegacyCompoundFileReadable(input: Buffer | WorkerVfsPayload, src: string): void {
  const reading = officeReadingFormat(src);
  if (!LEGACY_COMPOUND_FORMATS.has(reading)) return;
  withCompoundByteSource(input, (head, readRange) => {
    if (!startsWithBytes(head, CFBF_MAGIC)) return;
    const root = readCompoundFileRootFrom(readRange);
    if (root.status === 'malformed') {
      throw new CompoundFileStructureError(`Corrupt CFBF container: the .${src} file has a malformed OLE2 directory or allocation table.`);
    }
    if (root.status === 'unreadable' && root.directorySector !== undefined) {
      throw new CompoundFileStructureError(
        `Corrupt CFBF container: the sector chain starting at sector ${root.directorySector} reaches sector ${root.directorySector}, which the file does not hold.`
      );
    }
  });
}
