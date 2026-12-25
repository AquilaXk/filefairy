/**
 * Signature rules for formats that share their first bytes with a wider family, kept apart from the registry so that its
 * magic-byte gate stays a table: a gzip member holds compressed SVG as well as any other compressed file, and a PostScript
 * program is an Adobe Illustrator file when it carries Illustrator's prolog. The functions only read the bytes they are given.
 *
 * The variants mirror the open signature databases: freedesktop shared-mime-info (`freedesktop.org.xml.in`), the libmagic
 * rules (`magic/Magdir`) and Apache Tika (`tika-mimetypes.xml`). Where a rule is named in a comment, that project's entry
 * is the source of the byte pattern; where they disagree with the format specification, the specification decides.
 */

import { compoundFileVerdict, isCompatibleWorksCompoundFile, isNonOfficeCompoundFile } from './compound-file-kind';
import { isSubtitleHead, type SubtitleFormat } from 'filefairy-internal';
import { isUtf16LeText } from './utf16-text-signature';

/**
 * How many leading bytes of a file the spoof check reads (and the storage layer hands it): enough for every rule here. A
 * buffer of exactly this length may be the start of a longer file; a shorter one is the whole file.
 */
export const HEADER_WINDOW_BYTES = 64 * 1024;

/** Whether `buf` holds the bytes of `prefix` at `offset`. */
export function startsWithBytes(buf: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (offset + prefix.length > buf.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (buf[offset + i] !== prefix[i]) return false;
  }
  return true;
}

/** The prolog is ASCII; every byte maps to one character, whatever the rest of the file holds. */
const LATIN1 = /* @__PURE__ */ new TextDecoder('latin1');
/** ZIP entry names, read as UTF-8 the way the package writers store them. */
const UTF8 = /* @__PURE__ */ new TextDecoder('utf-8');

/**
 * Gzip members that hold an XML document, by extension, and the element that document opens with: compressed SVG
 * (`svgz`) and compressed AbiWord (`zabw`). shared-mime-info lists both as a gzip file by name only (and `<abiword` at
 * offset 0 to 256 for the plain `.abw`). This module only tells that the bytes are a gzip member; reading the inflated head
 * for the root element needs a decoder, which is the job of the server side gate (`security/file-guard`), because the
 * registry is imported by the browser components and the edge engines.
 */
const GZIPPED_XML_ROOT: Readonly<Record<string, string>> = { svgz: 'svg', zabw: 'abiword' };

function isGzippedXmlExtension(ext: string): boolean {
  return Object.hasOwn(GZIPPED_XML_ROOT, ext);
}

/** The root element that the gzip member under the name `ext` must hold; undefined for a name that is not a gzipped XML format. */
export function gzippedXmlRootOf(ext: string): string | undefined {
  return isGzippedXmlExtension(ext) ? GZIPPED_XML_ROOT[ext] : undefined;
}

/** Names that a gzip member may carry. */
export const GZIP_EXTENSIONS: ReadonlySet<string> = new Set(['gz', 'tgz', 'gzip', 'tar.gz']);
/** gzip member header (RFC 1952 section 2.3): ID1, ID2, compression method, flags, then MTIME, XFL and OS. */
const GZIP_HEADER_BYTES = 10;
const GZIP_DEFLATE_METHOD = 8;
const GZIP_METHOD_OFFSET = 2;
const GZIP_FLAGS_OFFSET = 3;
/** FLG bits 5 to 7 are reserved and must be zero (RFC 1952 section 2.3.1). */
const GZIP_RESERVED_FLAGS = 0xe0;

/**
 * True when the buffer opens with a well-formed gzip member header: the deflate method and no reserved flag. The stream
 * itself is inflated, bounded, where the file is read and refused there when it is not an SVG; this check only keeps a
 * stream that no gzip reader accepts from passing as compressed SVG.
 */
function hasGzipMemberHeader(buf: Uint8Array): boolean {
  return buf.length >= GZIP_HEADER_BYTES && buf[GZIP_METHOD_OFFSET] === GZIP_DEFLATE_METHOD && (buf[GZIP_FLAGS_OFFSET] & GZIP_RESERVED_FLAGS) === 0;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];
/** XML prolog items before the root element: processing instruction (declaration), comment, doctype. */
const XML_PROLOG_ITEMS: readonly { open: string; close: string }[] = [
  { open: '<?', close: '?>' },
  { open: '<!--', close: '-->' },
];
const DOCTYPE_OPEN = '<!doctype';
const ELEMENT_NAME = /<([A-Za-z_][\w.-]*)[\s/>]/y;

/** Index after the doctype that opens at `from`, past quotes, comments, and its internal subset; -1 when unclosed. */
function skipDoctype(text: string, from: number): number {
  let i = from + DOCTYPE_OPEN.length;
  let inSubset = false;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (inSubset && text.startsWith('<!--', i)) {
      const commentEnd = text.indexOf('-->', i + 4);
      if (commentEnd === -1) return -1;
      i = commentEnd + 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (!inSubset && ch === '[') {
      inSubset = true;
    } else if (inSubset && ch === ']') {
      inSubset = false;
    } else if (!inSubset && ch === '>') {
      return i + 1;
    }
    i++;
  }
  return -1;
}

/** Index after the prolog item (declaration, comment or doctype) at `at`, or -1 when none starts there or it is not closed. */
function skipPrologItem(text: string, at: number): number {
  for (const { open, close } of XML_PROLOG_ITEMS) {
    if (!text.startsWith(open, at)) continue;
    const end = text.indexOf(close, at + open.length);
    return end === -1 ? -1 : end + close.length;
  }
  return text.slice(at, at + DOCTYPE_OPEN.length).toLowerCase() === DOCTYPE_OPEN ? skipDoctype(text, at) : -1;
}

/**
 * The name of the root element of an XML document, in lower case, read from its head; undefined when the head is not XML
 * markup or ends inside the prolog. Only a byte order mark, white space, a declaration, comments and a doctype may come first.
 */
export function xmlRootElementName(head: Uint8Array): string | undefined {
  const start = startsWithBytes(head, UTF8_BOM) ? UTF8_BOM.length : 0;
  const text = LATIN1.decode(head.subarray(start));
  let at = 0;
  for (;;) {
    while (at < text.length) {
      const code = text.charCodeAt(at);
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0) at++;
      else break;
    }
    const next = skipPrologItem(text, at);
    if (next === -1) break;
    at = next;
  }
  ELEMENT_NAME.lastIndex = at;
  return ELEMENT_NAME.exec(text)?.[1].toLowerCase();
}

/**
 * Whether a buffer whose first bytes are a gzip signature may carry the extension `ext`. A gzipped XML name also needs a
 * well-formed member header here; its root element is checked by the server side gate.
 */
export function isGzipFamilyCompatible(ext: string, buf: Uint8Array): boolean {
  return GZIP_EXTENSIONS.has(ext) || (isGzippedXmlExtension(ext) && hasGzipMemberHeader(buf));
}

/** Adobe Illustrator artwork: PDF-compatible files (the default since CS) open with `%PDF`; versions 3 to 8 are PostScript. */
const ILLUSTRATOR_EXTENSION = 'ai';
/** PostScript programs by nature; a Type 1 font opens with `%!PS-AdobeFont` or `%!FontType1`, and its reader refuses a program that is no font. */
const POSTSCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(['ps', 'eps', 'pfa', 'pfb']);
/** The Illustrator header comments and procedure sets sit in the PostScript prolog, near the start of the file. */
const ILLUSTRATOR_PROLOG_BYTES = 8192;
/** `%%Creator: Adobe Illustrator`, the `%AI<n>_...` format comments, or the `Adobe_Illustrator_AI<n>` procedure set. */
const ILLUSTRATOR_MARKERS = /%%Creator:\s*Adobe Illustrator|%AI\d+_|Adobe_Illustrator_AI\d/;

/** Whether a buffer whose first bytes are `%!PS` may carry the extension `ext`. */
export function isPostScriptCompatible(ext: string, buf: Uint8Array): boolean {
  if (POSTSCRIPT_EXTENSIONS.has(ext)) return true;
  return ext === ILLUSTRATOR_EXTENSION && ILLUSTRATOR_MARKERS.test(LATIN1.decode(buf.subarray(0, ILLUSTRATOR_PROLOG_BYTES)));
}

/**
 * Raw AAC in ADTS frames (`.aac`) may open with an ID3v2 tag (ID3v2.4 section 3.1: "ID3", version, revision, flags and a
 * synchsafe size that excludes the 10-byte header and the optional 10-byte footer). libmagic and shared-mime-info read the
 * frame after the tag (`audio/x-hx-aac-adts`, `audio/aac`); the same is done here.
 */
export const ID3_MAGIC = [0x49, 0x44, 0x33];
const ID3_HEADER_BYTES = 10;
const ID3_FOOTER_BYTES = 10;
const ID3_FLAGS_OFFSET = 5;
const ID3_FOOTER_FLAG = 0x10;
const ID3_SIZE_OFFSET = 6;
const ID3_SIZE_BYTES = 4;
const ID3_SYNCHSAFE_BITS = 7;
const ID3_SYNCHSAFE_BYTE_LIMIT = 0x80;
const ID3_MAJOR_VERSIONS: ReadonlySet<number> = new Set([2, 3, 4]);
const ID3_REVISION_INVALID = 0xff;
/** ADTS (ISO/IEC 13818-7 section 6.2): a 12-bit syncword and layer bits 00; libmagic matches `beshort&0xFFF6 == 0xFFF0`. */
const ADTS_SYNC_BYTE = 0xff;
const ADTS_SYNC_MASK = 0xf6;
const ADTS_SYNC_VALUE = 0xf0;

/**
 * The sync word of an MPEG audio frame: eleven set bits, then layer bits that are not 00. FF FE, a Layer I frame with a CRC, is also the byte
 * order mark of UTF-16LE text, and text that reads as such (`isUtf16LeText`) is the likelier file.
 */
export function isMpegAudioSync(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0x00 && !isUtf16LeText(buf);
}

/** Where the payload after an ID3v2 tag starts, or undefined when the buffer does not open with a well-formed ID3v2 header. */
function id3v2PayloadOffset(buf: Uint8Array): number | undefined {
  const isId3 = buf.length >= ID3_HEADER_BYTES && startsWithBytes(buf, ID3_MAGIC);
  if (!isId3 || !ID3_MAJOR_VERSIONS.has(buf[3]) || buf[4] === ID3_REVISION_INVALID) return undefined;
  let size = 0;
  for (let index = 0; index < ID3_SIZE_BYTES; index++) {
    const byte = buf[ID3_SIZE_OFFSET + index];
    if (byte >= ID3_SYNCHSAFE_BYTE_LIMIT) return undefined;
    size = (size << ID3_SYNCHSAFE_BITS) | byte;
  }
  const footer = buf[ID3_FLAGS_OFFSET] & ID3_FOOTER_FLAG ? ID3_FOOTER_BYTES : 0;
  return ID3_HEADER_BYTES + size + footer;
}

/** Whether an ADTS frame header starts at `offset`; a byte past the end of the buffer reads as undefined and never matches. */
export function isAdtsFrameAt(buf: Uint8Array, offset: number): boolean {
  return buf[offset] === ADTS_SYNC_BYTE && (buf[offset + 1] & ADTS_SYNC_MASK) === ADTS_SYNC_VALUE;
}

/** FLAC stream marker (`fLaC`) that may follow a non-standard leading ID3v2 tag. */
const FLAC_STREAM_MAGIC = [0x66, 0x4c, 0x61, 0x43];

/**
 * What follows the ID3v2 tag at the start of the buffer: an ADTS frame, a FLAC `fLaC` marker, bytes of another kind,
 * or nothing to see because the tag (cover art makes it large) runs past a full header window. A buffer shorter than
 * the window is the whole file, so a tag that ends with no frame behind it leaves nothing: 'other'. Undefined when the
 * buffer does not open with an ID3v2 tag.
 */
export function id3v2Payload(buf: Uint8Array): 'adts' | 'flac' | 'flac-partial' | 'other' | 'beyond-window' | undefined {
  const offset = id3v2PayloadOffset(buf);
  if (offset === undefined) return undefined;
  if (offset + 1 >= buf.length) return buf.length >= HEADER_WINDOW_BYTES ? 'beyond-window' : 'other';
  if (isAdtsFrameAt(buf, offset)) return 'adts';
  if (offset + FLAC_STREAM_MAGIC.length <= buf.length) {
    return startsWithBytes(buf, FLAC_STREAM_MAGIC, offset) ? 'flac' : 'other';
  }
  const remaining = buf.length - offset;
  if (buf.length >= HEADER_WINDOW_BYTES && startsWithBytes(buf, FLAC_STREAM_MAGIC.slice(0, remaining), offset)) {
    return 'flac-partial';
  }
  return 'other';
}

/**
 * Formats that exist only as OLE2 compound files (Compound File Binary Format, [MS-CFB]): StarWriter, StarCalc and StarDraw
 * documents, Corel Presentations shows and Quattro Pro 9 workbooks. Their container signature is shared with every other
 * compound file, so the check reads the class ID of the root storage and the names under it (`compound-file-kind`), which is
 * how libmagic, LibreOffice and Tika tell them apart.
 */
export const COMPOUND_FILE_ONLY_EXTENSIONS: ReadonlySet<string> = new Set(['sdw', 'sdc', 'sda', 'shw', 'qpw']);

/** How a clear-text CGM starts (ISO 8632-4): the `BEGMF` command, after optional white space. The binary encoding starts with a command header. */
const CLEAR_TEXT_CGM_PATTERN = /^\s*BEGMF\b/i;
/** Bytes of a file that decide whether a CGM is clear text: white space, then the command. */
export const CGM_ENCODING_PROBE_BYTES = 64;

/** Whether the bytes are a clear-text CGM, the one encoding of a format the office suite reads that the in-process parser reads too. */
export function isClearTextCgm(head: Uint8Array): boolean {
  const probe = head.subarray(0, CGM_ENCODING_PROBE_BYTES);
  return !probe.includes(0) && CLEAR_TEXT_CGM_PATTERN.test(LATIN1.decode(probe));
}

/** Container signatures that the registry reads in more than one place. */
export const CFBF_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/**
 * DGN V7 design files open with the element stream identifier `08 09 FE 02`. DGN V8 files are compound files
 * ([MS-CFB]) whose root holds the `Dgn~H` header stream; the root is read as the other compound-file kinds are, so a
 * compound file of another kind (Word, Excel, Visio) is not taken for a DGN.
 */
export const DGN_V7_MAGIC: readonly number[] = [0x08, 0x09, 0xfe, 0x02];

/** Whether the bytes open with the V7 design file identifier. */
export function isDgnV7(buf: Uint8Array): boolean {
  return startsWithBytes(buf, DGN_V7_MAGIC);
}

/** Whether the bytes are a V8 compound file whose root storage names the `Dgn~H` stream. */
export function isDgnV8(buf: Uint8Array): boolean {
  if (!startsWithBytes(buf, CFBF_MAGIC)) return false;
  const verdict = compoundFileVerdict('dgn', buf);
  return verdict === 'match' || (verdict === 'unreadable' && buf.length === HEADER_WINDOW_BYTES);
}

/** Whether the bytes are a DGN design file of either generation. */
export function isDgn(buf: Uint8Array): boolean {
  return isDgnV7(buf) || isDgnV8(buf);
}

/** AAC in ADTS frames behind an ID3v2 tag. */
export function sniffAacContainer(buf: Uint8Array): 'audio/aac' | undefined {
  return id3v2Payload(buf) === 'adts' ? 'audio/aac' : undefined;
}

/** FLAC stream behind a leading ID3v2 tag. */
export function sniffFlacContainer(buf: Uint8Array): 'audio/flac' | undefined {
  return id3v2Payload(buf) === 'flac' ? 'audio/flac' : undefined;
}

/** `AT&TFORM`, the magic of a DjVu file (libdjvu/IFFByteStream.cpp `get_chunk`, lines 221 to 226, then the `FORM` chunk; shared-mime-info `image/vnd.djvu` and libmagic `djvu` match the same bytes). */
const DJVU_MAGIC = [0x41, 0x54, 0x26, 0x54, 0x46, 0x4f, 0x52, 0x4d];
/** The `FORM` types of a file that is a page (`DJVU`) or a document (`DJVM`), at offset 12 after the magic, the chunk size and no more. */
const DJVU_FORM_TYPES: readonly string[] = ['DJVU', 'DJVM'];
const DJVU_FORM_TYPE_OFFSET = 12;
const DJVU_FORM_TYPE_BYTES = 4;

export const PRE_OLE2_WORD_SIGNATURES: readonly (readonly number[])[] = [
  [0xfe, 0x37, 0x00, 0x23],
  [0xfe, 0x37, 0x00, 0x1c],
  [0xdb, 0xa5, 0x2d, 0x00],
  [0x9b, 0xa5, 0x21, 0x00],
  [0x31, 0xbe, 0x00, 0x00],
];

/**
 * JPEG XL (ISO/IEC 18181-1 and 18181-2): a bare codestream opens with the marker pair FF 0A, a file in the ISO base media container with
 * the 12-byte signature box `JXL ` (length 12, then 0D 0A 87 0A, the line-ending check of the PNG signature). shared-mime-info and libmagic
 * list both.
 */
export const JXL_CODESTREAM_SIGNATURE: readonly number[] = [0xff, 0x0a];
export const JXL_CONTAINER_SIGNATURE: readonly number[] = [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];

/** Whether the buffer opens with either JPEG XL signature. */
export function isJxl(buf: Uint8Array): boolean {
  return startsWithBytes(buf, JXL_CODESTREAM_SIGNATURE) || startsWithBytes(buf, JXL_CONTAINER_SIGNATURE);
}

/**
 * Formats that open with a fixed byte string no other kind shares, by the MIME type the registry sniffs for them (the
 * signatures of the format specifications, as listed by shared-mime-info and libmagic). The executable signatures (ELF, DOS
 * and Windows PE) are the security gate of the spoof check.
 */
const FIXED_SIGNATURES: readonly { mime: string; prefix: readonly number[] }[] = /* @__PURE__ */ (() => [
  { mime: 'image/png', prefix: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'application/pdf', prefix: [0x25, 0x50, 0x44, 0x46] },
  { mime: 'image/jpeg', prefix: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', prefix: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { mime: 'image/gif', prefix: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { mime: 'image/tiff', prefix: [0x49, 0x49, 0x2a, 0x00] },
  { mime: 'image/tiff', prefix: [0x49, 0x49, 0x2b, 0x00] },
  { mime: 'image/tiff', prefix: [0x4d, 0x4d, 0x00, 0x2a] },
  { mime: 'image/tiff', prefix: [0x4d, 0x4d, 0x00, 0x2b] },
  { mime: 'image/jxl', prefix: JXL_CODESTREAM_SIGNATURE },
  { mime: 'image/jxl', prefix: JXL_CONTAINER_SIGNATURE },
  { mime: 'application/x-7z-compressed', prefix: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { mime: 'application/gzip', prefix: [0x1f, 0x8b] },
  { mime: 'application/x-bzip2', prefix: [0x42, 0x5a, 0x68] },
  { mime: 'application/zstd', prefix: [0x28, 0xb5, 0x2f, 0xfd] },
  { mime: 'application/vnd.rar', prefix: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07] },
  { mime: 'audio/flac', prefix: [0x66, 0x4c, 0x61, 0x43] },
  { mime: 'audio/ogg', prefix: [0x4f, 0x67, 0x67, 0x53] },
  { mime: 'application/vnd.apache.parquet', prefix: [0x50, 0x41, 0x52, 0x31] },
  { mime: 'image/vnd.dgn', prefix: DGN_V7_MAGIC },
  { mime: 'application/postscript', prefix: [0x25, 0x21, 0x50, 0x53] },
  ...PRE_OLE2_WORD_SIGNATURES.map((prefix) => ({ mime: 'application/msword', prefix })),
  {
    mime: 'application/x-hwp',
    prefix: [
      0x48, 0x57, 0x50, 0x20, 0x44, 0x6f, 0x63, 0x75, 0x6d, 0x65, 0x6e, 0x74, 0x20, 0x46, 0x69, 0x6c, 0x65, 0x20,
      0x56, 0x33, 0x2e, 0x30, 0x30, 0x20, 0x1a, 0x01, 0x02, 0x03, 0x04, 0x05,
    ],
  },
  { mime: 'application/x-elf', prefix: [0x7f, 0x45, 0x4c, 0x46] },
  { mime: 'application/x-dosexec', prefix: [0x4d, 0x5a] },
])();

type FixedSignatureEntry = { mime: string; prefix: readonly number[] };
const FIXED_SIGNATURES_BY_FIRST_BYTE: (FixedSignatureEntry[] | undefined)[] = /* @__PURE__ */ (() => {
  const buckets: (FixedSignatureEntry[] | undefined)[] = Array.from({ length: 256 }, () => undefined);
  for (const entry of FIXED_SIGNATURES) {
    const first = entry.prefix[0];
    let bucket = buckets[first];
    if (!bucket) {
      bucket = [];
      buckets[first] = bucket;
    }
    bucket.push(entry);
  }
  return buckets;
})();

const ZSTD_SKIPPABLE_HEADER_BYTES = 8;
const ZSTD_SKIPPABLE_FIRST_BYTE_MASK = 0xf0;
const ZSTD_SKIPPABLE_FIRST_BYTE_PREFIX = 0x50;
const ZSTD_SKIPPABLE_MAGIC_TAIL = [0x2a, 0x4d, 0x18];
const BIFF_BOF_RECORD_IDS: ReadonlySet<number> = new Set([0x0009, 0x0209, 0x0409, 0x0809]);
const BIFF_BOF_LENGTHS: ReadonlySet<number> = new Set([4, 6, 8, 16, 20]);
const BIFF_BOF_SUBSTREAM_TYPES: ReadonlySet<number> = new Set([0x0005, 0x0006, 0x0010, 0x0020, 0x0040, 0x0100]);
const BIFF_BOF_MIN_LENGTH = 4;

function isZstdSkippableFrame(buf: Uint8Array): boolean {
  return (
    buf.length >= ZSTD_SKIPPABLE_HEADER_BYTES &&
    (buf[0] & ZSTD_SKIPPABLE_FIRST_BYTE_MASK) === ZSTD_SKIPPABLE_FIRST_BYTE_PREFIX &&
    startsWithBytes(buf, ZSTD_SKIPPABLE_MAGIC_TAIL, 1)
  );
}

export function isBiffStream(buf: Uint8Array): boolean {
  if (buf.length < 4 + BIFF_BOF_MIN_LENGTH) return false;
  const view = dataView(buf);
  const recordId = view.getUint16(0, true);
  const recordLength = view.getUint16(2, true);
  return (
    BIFF_BOF_RECORD_IDS.has(recordId) &&
    BIFF_BOF_LENGTHS.has(recordLength) &&
    buf.length >= 4 + recordLength &&
    BIFF_BOF_SUBSTREAM_TYPES.has(view.getUint16(6, true))
  );
}

/**
 * How far into a file the PDF readers look for the `%PDF-` header: pdf.js 6.3.289 `checkHeader` (src/core/document.js lines
 * 943-997 and 1125-1153, `find` with `limit = 1024`), Poppler 25.10 `PDFDoc::checkHeader` (poppler/PDFDoc.cc lines 119-121,
 * 348-388), qpdf 12.4.2 `Objects::parse` (libqpdf/QPDF_objects.cc lines 224-227) and shared-mime-info 2.4
 * (data/freedesktop.org.xml.in line 228, `offset="0:1024"`) all read the first 1,024 bytes, so files with a MacBinary header
 * or a line break in front of the header open in every one of them.
 */
const PDF_HEADER_SEARCH_BYTES = 1024;
const PDF_HEADER = '%PDF-';

/** Where `%PDF-` starts when all of it lies in the first 1,024 bytes, as pdf.js `find` requires; -1 when it does not. */
function pdfHeaderOffset(buf: Uint8Array): number {
  return LATIN1.decode(buf.subarray(0, PDF_HEADER_SEARCH_BYTES)).indexOf(PDF_HEADER);
}

/** Whether all of `%PDF-` lies in the first 1,024 bytes, as pdf.js `find` requires. */
export function hasPdfHeader(buf: Uint8Array): boolean {
  return pdfHeaderOffset(buf) >= 0;
}

/**
 * `pdf` from its `%PDF-` header on, as a view of the same memory, or `pdf` itself when the header is at byte 0 or lies
 * outside the first 1,024 bytes. pdf.js (`moveStart` after `checkHeader`) and qpdf take the header as the start of the
 * file and count cross-reference offsets from it, so a tool that does not search for the header itself is handed these
 * bytes. Ghostscript and LibreOffice decide what a file is from its first bytes: a file that opens with `\n%!PS` is a
 * PostScript program to Ghostscript and a PDF to qpdf and Poppler.
 */
export function pdfFromHeader<T extends Uint8Array>(pdf: T): T {
  const offset = pdfHeaderOffset(pdf);
  return offset > 0 ? (pdf.subarray(offset) as T) : pdf;
}

export function refusedWithoutSignature(ext: string, buf: Uint8Array): boolean {
  return ext === 'pdf' && !hasPdfHeader(buf);
}

/** The MIME type of the first fixed signature the buffer opens with; undefined when it opens with none. */
export function sniffFixedSignature(buf: Uint8Array): string | undefined {
  if (buf.length === 0) return undefined;
  const bucket = FIXED_SIGNATURES_BY_FIRST_BYTE[buf[0]];
  if (bucket !== undefined) {
    const fixed = bucket.find(({ prefix }) => startsWithBytes(buf, prefix))?.mime;
    if (fixed !== undefined) return fixed;
  }
  if (isZstdSkippableFrame(buf)) return 'application/zstd';
  if (isBiffStream(buf)) return 'application/vnd.ms-excel';
  return undefined;
}

/**
 * Whether `ext` names a format with no signature but its container's, and the bytes (sniffed as `sniffed`, undefined when
 * no signature matched) are not that container: a gzip member of XML (`.svgz`, `.zabw`).
 */
export function lacksOwnSignature(ext: string, sniffed: string | undefined): boolean {
  return isGzippedXmlExtension(ext) && sniffed !== 'application/gzip';
}

/** EMF (MS-EMF 2.2.9): the header record is type 1, and its signature field holds ` EMF` at byte 40. */
const EMF_HEADER_RECORD_TYPE = 1;
const EMF_SIGNATURE = 0x464d4520;
const EMF_SIGNATURE_OFFSET = 40;
/** WMF (MS-WMF 2.3.2.2, 2.2.2.6): an Aldus placeable header opens the file, or the standard header of 9 words (memory or disk metafile). */
const WMF_PLACEABLE_KEY = 0x9ac6cdd7;
const WMF_STANDARD_HEADER_WORDS = 9;
const WMF_STANDARD_HEADER_BYTES = 18;
/** Binary CGM (ISO 8632-3): the first command is BEGIN METAFILE, class 0 and id 1, so the 16-bit header is 0x0020 plus a parameter length of up to 31. */
const CGM_BEGIN_METAFILE_HEADERS = { first: 0x0020, last: 0x003f };
/** Visio keeps its drawing in a compound-file stream of this name, stored in UTF-16LE in the directory. */
const VISIO_STREAM_NAME: readonly number[] = [...'VisioDocument'].flatMap((char) => [char.charCodeAt(0), 0]);
/** CorelDRAW (libcdr `CDRDocument::isSupported`): a RIFF file whose form type starts with CDR, or an X4 and later ZIP package holding one of these entries. */
const CDR_RIFF_FORM_PREFIXES: ReadonlySet<string> = new Set(['CDR', 'cdr']);
const CDR_PACKAGE_ENTRIES: ReadonlySet<string> = new Set(['content/riffData.cdr', 'content/root.dat']);
/** The folders a CorelDRAW package keeps its parts in: the first entry of one that continues past the entries or bytes read. */
const CDR_PACKAGE_FOLDERS = ['content/', 'metadata/', 'color/'];
const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP_DATA_DESCRIPTOR_FLAG = 0x08;
/** The data descriptor (APPNOTE 4.3.9) with the signature that writers have adopted: signature, crc-32, compressed size, uncompressed size. */
const ZIP_DATA_DESCRIPTOR = 0x08074b50;
const ZIP_DATA_DESCRIPTOR_BYTES = 16;
const ZIP_DATA_DESCRIPTOR_SIZE_OFFSET = 8;
/** `P`, the first byte of every ZIP record signature. */
const ZIP_SIGNATURE_FIRST_BYTE = 0x50;

/** How far a walk of a ZIP's local file headers reads: at most `entries` headers, inside the first `bytes` bytes. */
interface ZipWalkLimits {
  entries: number;
  bytes: number;
}
/**
 * The type check reads the first entries of the header window: the packages put their marking entries first (a handful of
 * headers), and this keeps a ZIP of thousands of entries as cheap as one of a few.
 */
const ZIP_SNIFF_LIMITS: ZipWalkLimits = { entries: 64, bytes: HEADER_WINDOW_BYTES };
/**
 * The CorelDRAW check reads the first 1024 entries inside the first 16 MiB. A package keeps one data entry per page before
 * `content/root.dat` (in the 14-entry sample it is the 6th, after its single page), so a document of a few hundred pages puts the
 * marking entry past the 64 entries of the type check. 1024 leaves room for such a document and ends the walk of a ZIP of tens
 * of thousands of entries after that many headers. The 16 MiB bound keeps the one scan that costs by the byte, for the data
 * descriptor of an entry it sizes, to about 45 ms (141 ms for 64 MiB); a package whose marking entry lies beyond it is read as a
 * walk that did not end.
 */
const CDR_PACKAGE_LIMITS: ZipWalkLimits = { entries: 1024, bytes: 16 * 1024 * 1024 };

/** A view of the bytes for little- and big-endian reads; the registry runs in the browser and the edge engines, so no Node Buffer. */
function dataView(buf: Uint8Array): DataView {
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Whether `needle` occurs anywhere in `buf`. */
function includesBytes(buf: Uint8Array, needle: readonly number[]): boolean {
  for (let offset = buf.indexOf(needle[0]); offset !== -1 && offset + needle.length <= buf.length; offset = buf.indexOf(needle[0], offset + 1)) {
    if (startsWithBytes(buf, needle, offset)) return true;
  }
  return false;
}

/** A DjVu page or document: the `AT&TFORM` magic, then the chunk size and the form type `DJVU` or `DJVM`. */
function isDjvu(buf: Uint8Array): boolean {
  return startsWithBytes(buf, DJVU_MAGIC) && buf.length >= DJVU_FORM_TYPE_OFFSET + DJVU_FORM_TYPE_BYTES && DJVU_FORM_TYPES.includes(LATIN1.decode(buf.subarray(DJVU_FORM_TYPE_OFFSET, DJVU_FORM_TYPE_OFFSET + DJVU_FORM_TYPE_BYTES)));
}

function isEmf(buf: Uint8Array): boolean {
  const view = dataView(buf);
  return buf.length > EMF_SIGNATURE_OFFSET + 4 && view.getUint32(0, true) === EMF_HEADER_RECORD_TYPE && view.getUint32(EMF_SIGNATURE_OFFSET, true) === EMF_SIGNATURE;
}

function isWmf(buf: Uint8Array): boolean {
  const view = dataView(buf);
  if (buf.length >= 4 && view.getUint32(0, true) === WMF_PLACEABLE_KEY) return true;
  const type = buf.length >= WMF_STANDARD_HEADER_BYTES ? view.getUint16(0, true) : 0;
  return (type === 1 || type === 2) && view.getUint16(2, true) === WMF_STANDARD_HEADER_WORDS;
}

function isCgm(buf: Uint8Array): boolean {
  const header = buf.length >= 2 ? dataView(buf).getUint16(0, false) : 0;
  return (header >= CGM_BEGIN_METAFILE_HEADERS.first && header <= CGM_BEGIN_METAFILE_HEADERS.last) || isClearTextCgm(buf);
}

/** `##Sketch` and `##sK1`: the header line of a Skencil and an sK1 drawing; the programs also read the file inside a gzip or a bzip2 wrapper. */
const SKETCH_HEADERS: readonly (readonly number[])[] = [
  [0x23, 0x23, 0x53, 0x6b, 0x65, 0x74, 0x63, 0x68],
  [0x23, 0x23, 0x73, 0x4b, 0x31],
  [0x1f, 0x8b],
  [0x42, 0x5a, 0x68],
];

function isSketchDrawing(buf: Uint8Array): boolean {
  return SKETCH_HEADERS.some((header) => startsWithBytes(buf, header));
}

/**
 * A Visio file is a compound file whose directory names the `VisioDocument` stream. A directory that lies past the bytes read
 * cannot be searched, so a file that fills the whole header window with no such name is taken on its container signature.
 */
function isVisio(buf: Uint8Array): boolean {
  if (!startsWithBytes(buf, CFBF_MAGIC) || isNonOfficeCompoundFile(buf)) return false;
  return includesBytes(buf, VISIO_STREAM_NAME) || buf.length === HEADER_WINDOW_BYTES;
}

/** One entry of a ZIP, as its local file header (APPNOTE 4.3.7) gives it. */
interface ZipLocalEntry {
  name: string;
  /** The compression method; 0 is stored. */
  method: number;
  /** Where the entry's data starts. */
  dataOffset: number;
  /** The size of the data; undefined when a data descriptor (bit 3) sizes it and no descriptor lies inside the bytes. */
  storedLength: number | undefined;
}

/**
 * Where the data descriptor of the entry whose data starts at `dataOffset` begins (APPNOTE 4.3.9): a descriptor with the
 * signature whose compressed size is the distance from the start of the data. Bytes of the data that spell the signature are
 * passed over unless their next fields also say that size. Undefined when no such descriptor lies inside `head`.
 */
function findDataDescriptor(head: Uint8Array, view: DataView, dataOffset: number): number | undefined {
  for (let at = dataOffset; at + ZIP_DATA_DESCRIPTOR_BYTES <= head.length; at++) {
    if (head[at] === ZIP_SIGNATURE_FIRST_BYTE && view.getUint32(at, true) === ZIP_DATA_DESCRIPTOR && view.getUint32(at + ZIP_DATA_DESCRIPTOR_SIZE_OFFSET, true) === at - dataOffset) return at;
  }
  return undefined;
}

/**
 * The entries a ZIP names in its local file headers, in order, from the start of the bytes. The walk reads at most the first
 * `limits.entries` entries inside the first `limits.bytes` bytes, so that its cost does not grow with the file, and stops where the
 * headers end, where a header cannot be skipped (its data is sized by a descriptor that is not found, or runs past the bytes) or
 * where the bytes end. `complete` is true only when the entries are all of them: the next record is not a local file header.
 */
function readZipLocalEntries(buf: Uint8Array, limits: ZipWalkLimits): { entries: ZipLocalEntry[]; complete: boolean } {
  const head = buf.subarray(0, Math.min(buf.length, limits.bytes));
  const view = dataView(head);
  const entries: ZipLocalEntry[] = [];
  let offset = 0;
  while (offset + ZIP_LOCAL_HEADER_BYTES <= head.length && view.getUint32(offset, true) === ZIP_LOCAL_HEADER) {
    if (entries.length === limits.entries) return { entries, complete: false };
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameOffset = offset + ZIP_LOCAL_HEADER_BYTES;
    if (nameOffset + nameLength > head.length) return { entries, complete: false };
    const dataOffset = nameOffset + nameLength + extraLength;
    const sizedByDescriptor = (view.getUint16(offset + 6, true) & ZIP_DATA_DESCRIPTOR_FLAG) !== 0;
    let storedLength: number | undefined = view.getUint32(offset + 18, true);
    let trailerLength = 0;
    if (sizedByDescriptor) {
      const descriptorAt = findDataDescriptor(head, view, dataOffset);
      storedLength = descriptorAt === undefined ? undefined : descriptorAt - dataOffset;
      trailerLength = ZIP_DATA_DESCRIPTOR_BYTES;
    }
    entries.push({ name: UTF8.decode(head.subarray(nameOffset, nameOffset + nameLength)), method: view.getUint16(offset + 8, true), dataOffset, storedLength });
    if (storedLength === undefined) return { entries, complete: false };
    offset = dataOffset + storedLength + trailerLength;
  }
  return { entries, complete: offset + ZIP_LOCAL_HEADER_BYTES <= head.length };
}

const ZIP_MIME = 'application/zip';
const HWPX_MIME = 'application/hwp+zip';
const MIMETYPE_ENTRY = 'mimetype';
/** The longest media type read from the `mimetype` entry; the registered ones are well under it. */
const MAX_MEDIA_TYPE_BYTES = 256;

/**
 * The packages whose first entry `mimetype` holds their media type (EPUB OCF 3.3 section 4.3.3; OpenDocument 1.3 part 2 section
 * 3.3; HWPX has the same layout). A media type is a family's when it equals it or continues with `-`, the way the OpenDocument
 * templates, masters and web variants do (`text-template`).
 */
const MEDIA_TYPE_PACKAGES: readonly string[] = [
  'application/epub+zip',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  HWPX_MIME,
];

/**
 * The Office Open XML packages by the folder of their main part (ECMA-376 part 2 / ISO/IEC 29500-2: the main part is the target
 * of the `officeDocument` relationship in `_rels/.rels`, and these folders are where the three applications keep it).
 */
const OOXML_PACKAGE_FOLDERS: ReadonlyArray<readonly [folder: string, mime: string]> = [
  ['word/', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt/', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
];
/** HWPX keeps its body in `Contents/section0.xml` and further sections (KS X 6101). */
const HWPX_SECTION_PREFIX = 'Contents/section';

/** The media type text of a stored `mimetype` entry of `head`, or undefined when it cannot be read from the bytes: compressed, longer than a media type, or past the end. */
function storedMediaType(head: Uint8Array, entry: ZipLocalEntry): string | undefined {
  if (entry.method !== 0 || entry.storedLength === undefined || entry.storedLength > MAX_MEDIA_TYPE_BYTES) return undefined;
  const end = entry.dataOffset + entry.storedLength;
  return end <= head.length ? LATIN1.decode(head.subarray(entry.dataOffset, end)).trim() : undefined;
}

function packageOfMediaType(mediaType: string): string | undefined {
  return MEDIA_TYPE_PACKAGES.find((family) => mediaType === family || mediaType.startsWith(`${family}-`));
}

/**
 * The type of a ZIP file, decided by what the container says and never by bytes inside an entry's data: the media type in a
 * first entry named `mimetype`, else the first entry under the main-part folder of an Office Open XML package, else a
 * `Contents/section` entry (HWPX), else plain ZIP. A package whose marking entries lie past the entries and bytes read
 * is plain ZIP, which every ZIP name accepts. Libmagic reads the same things: the `mimetype` entry first in the file, and the
 * names of the first entries (its rule follows the `PK\3\4` headers); Apache Tika reads the entry named `mimetype` and the
 * entry names of the package.
 */
export function sniffZipPackage(buf: Uint8Array): string {
  const head = buf.subarray(0, HEADER_WINDOW_BYTES);
  const { entries } = readZipLocalEntries(head, ZIP_SNIFF_LIMITS);
  const first = entries[0];
  const declared = first?.name === MIMETYPE_ENTRY ? packageOfMediaType(storedMediaType(head, first) ?? '') : undefined;
  if (declared !== undefined) return declared;
  let sawHwpx = false;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i].name;
    for (let j = 0; j < OOXML_PACKAGE_FOLDERS.length; j++) {
      const [folder, mime] = OOXML_PACKAGE_FOLDERS[j];
      if (name.startsWith(folder)) return mime;
    }
    if (!sawHwpx && name.startsWith(HWPX_SECTION_PREFIX)) {
      sawHwpx = true;
    }
  }
  return sawHwpx ? HWPX_MIME : ZIP_MIME;
}

function isCorelDraw(buf: Uint8Array): boolean {
  if (buf.length >= 12 && LATIN1.decode(buf.subarray(0, 4)) === 'RIFF') return CDR_RIFF_FORM_PREFIXES.has(LATIN1.decode(buf.subarray(8, 11)));
  const { entries, complete } = readZipLocalEntries(buf, CDR_PACKAGE_LIMITS);
  const names = entries.map((entry) => entry.name);
  if (names.some((name) => CDR_PACKAGE_ENTRIES.has(name))) return true;
  return !complete && names.length > 0 && CDR_PACKAGE_FOLDERS.some((folder) => names[0].startsWith(folder));
}

/**
 * Whether the bytes are a compound file of the kind `ext` names. A directory that lies past the bytes read cannot be searched by this
 * check, so a buffer of exactly the header window that names no kind in the part read is taken on its container signature, as a
 * Visio file is. The callers that hold a whole file on disk or in a store do not stop there: `security/file-guard` reads their
 * directory sectors at their offsets, so for them only a verdict on the real root decides.
 */
function isCompoundFileOfKind(ext: string, buf: Uint8Array): boolean {
  if (!startsWithBytes(buf, CFBF_MAGIC)) return false;
  const verdict = compoundFileVerdict(ext, buf);
  return verdict === 'match' || (verdict === 'unreadable' && buf.length === HEADER_WINDOW_BYTES);
}

const COMPOUND_FILE_CHECKS: Readonly<Record<string, (buf: Uint8Array) => boolean>> = /* @__PURE__ */ (() =>
  Object.fromEntries(
    [...COMPOUND_FILE_ONLY_EXTENSIONS].map((ext) => [ext, (buf: Uint8Array) => isCompoundFileOfKind(ext, buf)])
  ))();

const LOTUS_WORD_PRO_MAGICS: readonly (readonly number[])[] = [
  [0x57, 0x6f, 0x72, 0x64, 0x50, 0x72, 0x6f, 0x00],
  [0x57, 0x6f, 0x72, 0x64, 0x50, 0x72, 0x6f, 0x0d],
];
const WORDPERFECT_MAGIC = [0xff, 0x57, 0x50, 0x43];
const SONY_LRF_MAGIC = [0x4c, 0x00, 0x52, 0x00, 0x46, 0x00, 0x00, 0x00];
/** `ITSF`: the header of a Compiled HTML Help (ITS) file; `ITOLITLS`: a Microsoft Reader book; `!!8-Bit!!`: a Psion TCR book; `SNBP000B`: a Bambook SNB book. */
const CHM_MAGIC = [0x49, 0x54, 0x53, 0x46];
const MS_READER_LIT_MAGIC = [0x49, 0x54, 0x4f, 0x4c, 0x49, 0x54, 0x4c, 0x53];
const PSION_TCR_MAGIC = [0x21, 0x21, 0x38, 0x2d, 0x42, 0x69, 0x74, 0x21, 0x21];
const BAMBOOK_SNB_MAGIC = [0x53, 0x4e, 0x42, 0x50, 0x30, 0x30, 0x30, 0x42];
const PALM_PDB_NAME_BYTES = 32;
const PALM_PDB_TYPE_OFFSET = 60;
const PALM_PDB_TYPE_BYTES = 8;
const PALM_PDB_NEXT_RECORD_LIST_OFFSET = 72;
const PALM_PDB_NUM_RECORDS_OFFSET = 76;
const PALM_PDB_HEADER_BYTES = 78;
const PALM_PDB_SIGNATURES: ReadonlySet<string> = new Set([
  'TEXtREAd',
  'DataPlkr',
  'TEXtTlDc',
  'zTXTGPlm',
  'PNRdPPrs',
  'PNRdPPr2',
  'DataSprd',
  'ToGoToGo',
]);
const PALM_MOBI_SIGNATURES: ReadonlySet<string> = new Set(['BOOKMOBI', 'TEXtREAd']);
const NON_PALM_ASCII_PREFIXES: readonly (readonly number[])[] = [
  ID3_MAGIC,
  [0x52, 0x49, 0x46, 0x46],
  [0x77, 0x4f, 0x46, 0x46],
  [0x77, 0x4f, 0x46, 0x32],
  [0x4f, 0x54, 0x54, 0x4f],
  [0x49, 0x53, 0x4f, 0x2d, 0x31, 0x30, 0x33, 0x30, 0x33, 0x2d, 0x32, 0x31],
];

function isLotusWordPro(buf: Uint8Array): boolean {
  return LOTUS_WORD_PRO_MAGICS.some((magic) => startsWithBytes(buf, magic));
}

/** Lotus 1-2-3 BOF record (opcode 0) of release 1 and 2 (`.wks`, `.wk1`): 2 bytes of revision. */
const LOTUS_WKS_BOF_MAGIC = [0x00, 0x00, 0x02, 0x00] as const;
/** The BOF record of release 3 and later (`.wk3`, `.wk4`, `.123`) is 0x1A bytes long, so its revision sits behind another length. */
const LOTUS_WK3_BOF_MAGIC = [0x00, 0x00, 0x1a, 0x00] as const;

function isWindowsCursorHeader(buf: Uint8Array, count: number): boolean {
  const dirEnd = 6 + count * 16;
  if (count === 0 || buf.length < dirEnd) return false;
  const view = dataView(buf);
  const fullFile = buf.length < HEADER_WINDOW_BYTES;
  for (let i = 0; i < count; i += 1) {
    const entryOffset = 6 + i * 16;
    if (buf[entryOffset + 3] !== 0) return false;
    const bytesInRes = view.getUint32(entryOffset + 8, true);
    const imageOffset = view.getUint32(entryOffset + 12, true);
    if (bytesInRes === 0 || imageOffset < dirEnd) return false;
    if (fullFile && imageOffset >= buf.length) return false;
  }
  return true;
}

/** Whether the bytes start with the BOF record of Lotus 1-2-3 release 3 and later (`.wk3`, `.wk4`, `.123`), which no in-process reader reads. */
export function isLotusRelease3Bof(buf: Uint8Array): boolean {
  if (buf.length < 6 || !startsWithBytes(buf, LOTUS_WK3_BOF_MAGIC)) return false;
  const revision = dataView(buf).getUint16(4, true);
  return revision >= 0x1000 && revision <= 0x1005;
}

function isLotusWksBof(buf: Uint8Array): boolean {
  if (isLotusRelease3Bof(buf)) return true;
  if (buf.length < 6) return false;
  const revision = dataView(buf).getUint16(4, true);
  if (!startsWithBytes(buf, LOTUS_WKS_BOF_MAGIC)) return false;
  const validRevision = (revision >= 0x0400 && revision <= 0x040f) || revision === 0x0008;
  if (!validRevision) return false;
  return !(revision <= 0x040f && isWindowsCursorHeader(buf, revision));
}

function isWordPerfect(buf: Uint8Array): boolean {
  return startsWithBytes(buf, WORDPERFECT_MAGIC) || isCompoundFileOfKind('wpd', buf);
}

function isWks(buf: Uint8Array): boolean {
  if (isLotusWksBof(buf)) return true;
  if (!startsWithBytes(buf, CFBF_MAGIC)) return false;
  return isCompatibleWorksCompoundFile(buf, HEADER_WINDOW_BYTES);
}

function isSonyLrf(buf: Uint8Array): boolean {
  return startsWithBytes(buf, SONY_LRF_MAGIC);
}

function startsWith(magic: readonly number[]): (buf: Uint8Array) => boolean {
  return (buf) => startsWithBytes(buf, magic);
}

/**
 * A PalmDB database name (32 bytes at offset 0): printable bytes followed by NUL padding, or all 32 NUL bytes
 * when a book has no ASCII title (e.g. calibre's MOBI 6/8 writers NUL-pad an empty `ascii_filename(title)`).
 * Rejects control bytes before NUL and any non-NUL byte after NUL so binary headers starting with 0x00 do not pass.
 */
function hasValidPalmDbName(buf: Uint8Array): boolean {
  let seenNul = false;
  for (let i = 0; i < PALM_PDB_NAME_BYTES; i++) {
    const b = buf[i];
    if (b === 0) {
      seenNul = true;
    } else if (seenNul || b < 0x20 || b === 0x7f || b === 0xff) {
      return false;
    }
  }
  return true;
}

const MACHO_THIN_MAGICS: ReadonlySet<number> = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const MACHO_FAT_MAGICS: ReadonlySet<number> = new Set([0xcafebabe, 0xcafebabf]);
const MACHO_FAT_HEADER_MIN_BYTES = 12;
const MACHO_FAT_MAX_ARCHES = 20;
const MACHO_APPLE_CPU_TYPES: ReadonlySet<number> = new Set([7, 12, 18, 0x01000007, 0x0100000c, 0x01000012]);

/**
 * True when `buf` starts with a Mach-O thin or Universal binary header.
 * For 0xCAFEBABE / 0xCAFEBABF (0xCAFEBABE is shared with Java `.class`), verifies `1 <= nfat_arch <= 20` and an Apple CPU type at offset 8.
 */
export function isMachO(buf: Uint8Array): boolean {
  if (buf.length < 4) return false;
  const view = dataView(buf);
  const magic = view.getUint32(0, false);
  if (MACHO_THIN_MAGICS.has(magic)) return true;
  if (!MACHO_FAT_MAGICS.has(magic) || buf.length < MACHO_FAT_HEADER_MIN_BYTES) return false;
  const nfatArch = view.getUint32(4, false);
  const firstCpuType = view.getUint32(8, false);
  return nfatArch >= 1 && nfatArch <= MACHO_FAT_MAX_ARCHES && MACHO_APPLE_CPU_TYPES.has(firstCpuType);
}

function containsPdfHeaderInWindow(buf: Uint8Array, limit: number): boolean {
  const end = Math.min(buf.length, limit) - 5;
  for (let i = 0; i <= end; i++) {
    if (
      buf[i] === 0x25 &&
      buf[i + 1] === 0x50 &&
      buf[i + 2] === 0x44 &&
      buf[i + 3] === 0x46 &&
      buf[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

function readPalmDbType(buf: Uint8Array, skipAlreadyChecked = false): string | undefined {
  if (buf.length < PALM_PDB_HEADER_BYTES || !hasValidPalmDbName(buf)) return undefined;
  if (
    ((buf[PALM_PDB_NEXT_RECORD_LIST_OFFSET] << 24) |
      (buf[PALM_PDB_NEXT_RECORD_LIST_OFFSET + 1] << 16) |
      (buf[PALM_PDB_NEXT_RECORD_LIST_OFFSET + 2] << 8) |
      buf[PALM_PDB_NEXT_RECORD_LIST_OFFSET + 3]) !== 0
  ) {
    return undefined;
  }
  const numRecords = (buf[PALM_PDB_NUM_RECORDS_OFFSET] << 8) | buf[PALM_PDB_NUM_RECORDS_OFFSET + 1];
  if (numRecords < 1) return undefined;
  if (!skipAlreadyChecked && isLotusWordPro(buf)) return undefined;
  for (let i = 0; i < NON_PALM_ASCII_PREFIXES.length; i++) {
    if (startsWithBytes(buf, NON_PALM_ASCII_PREFIXES[i])) return undefined;
  }
  if (
    containsPdfHeaderInWindow(buf, PALM_PDB_HEADER_BYTES) ||
    (!skipAlreadyChecked && (sniffFixedSignature(buf) !== undefined || isDjvu(buf)))
  ) {
    return undefined;
  }
  return String.fromCharCode(
    buf[PALM_PDB_TYPE_OFFSET],
    buf[PALM_PDB_TYPE_OFFSET + 1],
    buf[PALM_PDB_TYPE_OFFSET + 2],
    buf[PALM_PDB_TYPE_OFFSET + 3],
    buf[PALM_PDB_TYPE_OFFSET + 4],
    buf[PALM_PDB_TYPE_OFFSET + 5],
    buf[PALM_PDB_TYPE_OFFSET + 6],
    buf[PALM_PDB_TYPE_OFFSET + 7]
  );
}

function isPalmDocPdb(buf: Uint8Array): boolean {
  const palmType = readPalmDbType(buf);
  return palmType !== undefined && PALM_PDB_SIGNATURES.has(palmType);
}

function isMobiPalmDb(buf: Uint8Array): boolean {
  const palmType = readPalmDbType(buf);
  return palmType !== undefined && PALM_MOBI_SIGNATURES.has(palmType);
}

function isAnyPalmDb(buf: Uint8Array): boolean {
  const palmType = readPalmDbType(buf, true);
  return palmType !== undefined && (PALM_PDB_SIGNATURES.has(palmType) || PALM_MOBI_SIGNATURES.has(palmType));
}

const PALM_DB_EXTENSIONS: ReadonlySet<string> = new Set(['pdb', 'mobi', 'azw', 'azw3', 'azw4', 'prc']);
const NON_CFBF_MIME_EXTENSIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  'application/x-hwp': new Set(['hwp']),
  'application/msword': new Set(['doc', 'dot']),
  'application/vnd.ms-excel': new Set(['xls', 'xlt']),
  'font/woff': new Set(['woff']),
  'font/woff2': new Set(['woff2']),
  'font/otf': new Set(['otf', 'ttf']),
  'font/ttf': new Set(['otf', 'ttf']),
};

/** A subtitle file is text of its own format: the header window of the file, read as text, opens like the format named. */
function subtitleCheck(format: SubtitleFormat): (buf: Uint8Array) => boolean {
  return (buf) => isSubtitleHead(format, buf.subarray(0, HEADER_WINDOW_BYTES));
}

const OWN_SIGNATURE_CHECKS: Readonly<Record<string, (buf: Uint8Array) => boolean>> = /* @__PURE__ */ (() => ({
  jxl: isJxl,
  srt: subtitleCheck('srt'),
  vtt: subtitleCheck('vtt'),
  ass: subtitleCheck('ass'),
  ssa: subtitleCheck('ssa'),
  sub: subtitleCheck('sub'),
  djvu: isDjvu,
  djv: isDjvu,
  emf: isEmf,
  wmf: isWmf,
  cgm: isCgm,
  sk: isSketchDrawing,
  sk1: isSketchDrawing,
  dgn: isDgn,
  vsd: isVisio,
  cdr: isCorelDraw,
  lwp: isLotusWordPro,
  wpd: isWordPerfect,
  wks: isWks,
  wk3: isLotusRelease3Bof,
  wk4: isLotusRelease3Bof,
  '123': isLotusRelease3Bof,
  lrf: isSonyLrf,
  chm: startsWith(CHM_MAGIC),
  lit: startsWith(MS_READER_LIT_MAGIC),
  tcr: startsWith(PSION_TCR_MAGIC),
  snb: startsWith(BAMBOOK_SNB_MAGIC),
  pdb: isPalmDocPdb,
  mobi: isMobiPalmDb,
  azw: isMobiPalmDb,
  azw3: isMobiPalmDb,
  azw4: isMobiPalmDb,
  prc: isMobiPalmDb,
  ...COMPOUND_FILE_CHECKS,
}))();

export function ownSignatureVerdict(ext: string, buf: Uint8Array, sniffed?: string): boolean | undefined {
  if (isMachO(buf)) return false;
  if (Object.hasOwn(OWN_SIGNATURE_CHECKS, ext)) {
    if (sniffed !== undefined && PALM_DB_EXTENSIONS.has(ext)) return false;
    return OWN_SIGNATURE_CHECKS[ext](buf);
  }
  if (sniffed !== undefined && Object.hasOwn(NON_CFBF_MIME_EXTENSIONS, sniffed) && !startsWithBytes(buf, CFBF_MAGIC)) {
    return NON_CFBF_MIME_EXTENSIONS[sniffed].has(ext);
  }
  const isForeignOwnSignature =
    isDjvu(buf) ||
    isLotusWordPro(buf) ||
    isSonyLrf(buf) ||
    (sniffed === undefined && isAnyPalmDb(buf)) ||
    startsWithBytes(buf, WORDPERFECT_MAGIC) ||
    (startsWithBytes(buf, CFBF_MAGIC) && isNonOfficeCompoundFile(buf));
  return isForeignOwnSignature ? false : undefined;
}

/**
 * Format ids that are files of another format under a name of their own: a PDF/A file is a PDF, a generic presentation an Office Open
 * XML presentation, an animated WebP a WebP, an ALAC file an MP4 audio file, a 7-Zip tarball a 7-Zip archive, a Keynote bundle a Keynote
 * package. The spoof check applies the signature rules of the format the id stands for.
 */
const SIGNATURE_FORMAT_OF_ID: Readonly<Record<string, string>> = {
  pdfa: 'pdf',
  presentation: 'pptx',
  webpvideo: 'webp',
  alac: 'm4a',
  'tar.7z': '7z',
  keynotes: 'key',
};

/** The format whose signature rules hold a file declared as `declaredExtensionOrFormatId`: the name without its dot and in lower case, or the format an alias id stands for. */
export function signatureFormatOf(declaredExtensionOrFormatId: string): string {
  const declared = declaredExtensionOrFormatId.toLowerCase().replace(/^\./, '').trim();
  return Object.hasOwn(SIGNATURE_FORMAT_OF_ID, declared) ? SIGNATURE_FORMAT_OF_ID[declared] : declared;
}
