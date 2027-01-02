import {
  CONCURRENCY_LIMIT_NOTE,
  CLIENT_CLOSED_DESCRIPTION,
  IDEMPOTENT_REPLAYED_RESPONSE_HEADERS,
  JOB_TIMEOUT_DESCRIPTION,
  LENGTH_REQUIRED_DESCRIPTION,
  PLAN_FILE_LIMIT_DESCRIPTION,
  PROCESSING_TIME_RESPONSE_HEADERS,
  WEB_SINGLE_REQUEST_LIMIT_DESCRIPTION,
  createCodedErrorResponse,
  createDynamicBinaryResponse,
  createErrorResponse,
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  createTooManyRequestsResponse,
  jsonBody,
  multipartBody,
  requireScope,
} from '../shared';
import { formatBytes } from '@/lib/format-bytes';
import {
  ALL_API_TOOLS,
  isWatermarkTool,
  MAX_EXTRACTED_BYTES,
  MAX_EXTRACTED_ENTRIES,
  MAX_TOOL_FILES,
  MAX_TOOL_OPTIONS_CHARS,
  MAX_TOOL_OUTPUT_BYTES,
  type ApiTool,
} from '@/lib/tools/tool-names';
import { SINGLE_REQUEST_FILE_MAX_BYTES } from '@/lib/plan-limits';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';

const INTERNAL = { 'x-internal': true };
const ANONYMOUS_OR_SCOPE = (scope: string) => [...requireScope(scope), {}];

const TOOL_RUN_NOTE = `Conversions and tool runs are unlimited when commercial pricing is suspended (\`PRICING_ENABLED=false\`, default). Anonymous callers still meet the same IP burst rate limit and concurrency limit as \`POST /api/convert\`. The \`options\` field is at most ${MAX_TOOL_OPTIONS_CHARS} characters and only the keys named here are read; the file answered is at most ${formatBytes(MAX_TOOL_OUTPUT_BYTES)}. A run stopped by its deadline or a disconnect keeps its concurrency slot until the work has ended.`;

const TOOL_FILES_PROPERTY = (description: string) => ({
  type: 'array',
  items: { type: 'string', format: 'binary' },
  description: `${description} Up to ${formatBytes(SINGLE_REQUEST_FILE_MAX_BYTES)} in total, the most one request carries.`,
});

/** What a tool answers with: the media types of the file, the JSON listing of an unpacked archive, or a JSON report. */
type ToolAnswer =
  | { description: string; mediaTypes: string[] }
  | { description: string; listing: true }
  | { description: string; jsonSchema: Record<string, unknown> };

const VERIFY_SIGNATURE_REPORT_SCHEMA = {
  type: 'object',
  required: ['valid', 'signatureCount', 'signatures'],
  properties: {
    valid: { type: 'boolean' },
    signatureCount: { type: 'integer', minimum: 0 },
    signatures: {
      type: 'array',
      items: {
        type: 'object',
        required: [
          'byteRangeValid',
          'integrityValid',
          'signer',
          'issuer',
          'validFrom',
          'validTo',
          'subFilter',
          'coversWholeDocument',
          'reason',
        ],
        properties: {
          byteRangeValid: { type: 'boolean' },
          integrityValid: { type: 'boolean' },
          signer: { type: 'string', nullable: true },
          issuer: { type: 'string', nullable: true },
          validFrom: { type: 'string', nullable: true },
          validTo: { type: 'string', nullable: true },
          subFilter: { type: 'string', nullable: true },
          coversWholeDocument: { type: 'boolean' },
          reason: { type: 'string', nullable: true },
        },
      },
    },
  },
};

/** What each API tool takes and answers, in the order of `ALL_API_TOOLS`. */
const TOOL_DOCS: Record<ApiTool, { summary: string; operationId: string; description: string; files: string; options: string; answer: ToolAnswer }> = {
  merge: {
    summary: 'Merge PDFs (Web Application)',
    operationId: 'toolMergeInternal',
    description: `Joins 2 to ${MAX_TOOL_FILES} PDF files, in the order sent, into one PDF. Runs the code of the \`merge\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The PDF files to merge, in order.',
    options: 'Optional JSON `{"password": "..."}` for password-protected PDFs.',
    answer: { description: 'The merged PDF.', mediaTypes: ['application/pdf'] },
  },
  'archive-create': {
    summary: 'Create an Archive (Web Application)',
    operationId: 'toolArchiveCreateInternal',
    description: `Packs 1 to ${MAX_TOOL_FILES} files into one archive. Files of one name are kept apart by renaming. Supports ZIP/7z password encryption, compression levels 1..9, and TAR.ZST / TAR.XZ formats. Runs the code of the \`archive.create\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The files to pack.',
    options: 'JSON `{"format": "zip" | "7z" | "tar" | "tar.gz" | "tar.bz2" | "tar.zst" | "tar.xz", "compressionLevel": 1..9, "password": "..."}`; ZIP by default (`password` applies to `zip` and `7z`).',
    answer: {
      description: 'The archive, in the format asked for.',
      mediaTypes: [
        'application/zip',
        'application/x-7z-compressed',
        'application/x-tar',
        'application/gzip',
        'application/x-bzip2',
        'application/zstd',
        'application/x-xz',
      ],
    },
  },
  'archive-extract': {
    summary: 'Extract an Archive (Web Application)',
    operationId: 'toolArchiveExtractInternal',
    description: `Unpacks one archive (ZIP, 7Z, RAR, TAR, TAR.GZ/TGZ, TAR.BZ2/TBZ2/TBZ, TAR.XZ/TXZ, TAR.ZST/TZST, BZ2, XZ, ZST or GZ), stores each extracted file, and lists them as JSON \`{ "success": true, "entries": [{ "name", "size", "mimeType", "key", "url" }] }\`. Supports optional selective \`entries\` path/glob filtering with path-traversal rejection. Each name is the leaf of the entry, never a path, and two of one name are kept apart. At most ${MAX_EXTRACTED_ENTRIES} files and ${formatBytes(MAX_EXTRACTED_BYTES)} in total are listed; the limits of the job graph on the unpacked size and its ratio to the archive apply. Runs the code of the \`archive.extract\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one archive to unpack.',
    options: 'Optional JSON `{"password": "...", "entries": ["docs/*.pdf", "readme.txt"]}` for password-protected or selective archive extraction.',
    answer: { description: 'The stored extracted files of the archive.', listing: true },
  },
  split: {
    summary: 'Split a PDF (Web Application)',
    operationId: 'toolSplitInternal',
    description: `Cuts one PDF into parts and answers them as one ZIP. Runs the code of the \`pdf.split-pages\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to split.',
    options: 'JSON `{"split": {"ranges": "1-3,5"}}` for one part per range, `{"split": {"everyNPages": 2}}` for one part per that many pages, or `{}` for one part per page.',
    answer: { description: 'A ZIP of the parts.', mediaTypes: ['application/zip'] },
  },
  rotate: {
    summary: 'Rotate PDF Pages (Web Application)',
    operationId: 'toolRotateInternal',
    description: `Turns the pages of one PDF clockwise. Runs the code of the \`pdf.rotate-pages\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to rotate.',
    options: 'JSON `{"rotate": {"rotation": 90 | 180 | 270, "pages": "1-3,5"}}` or `{"rotate": {"rotations": [{"rotation": 90, "pages": "1-2"}]}}`; every page when `pages` is left out.',
    answer: { description: 'The rotated PDF.', mediaTypes: ['application/pdf'] },
  },
  protect: {
    summary: 'Protect a PDF (Web Application)',
    operationId: 'toolProtectInternal',
    description: `Encrypts one PDF document with user and owner passwords and configurable permissions. Runs the code of the \`pdf.protect\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to protect.',
    options: 'JSON with userPassword, ownerPassword, keyLength (128 or 256), permissions.',
    answer: { description: 'The protected PDF.', mediaTypes: ['application/pdf'] },
  },
  unlock: {
    summary: 'Unlock a PDF (Web Application)',
    operationId: 'toolUnlockInternal',
    description: `Removes password protection and restrictions from one PDF document. Runs the code of the \`pdf.unlock\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to unlock.',
    options: 'JSON with password and confirmEditRights.',
    answer: { description: 'The unlocked PDF.', mediaTypes: ['application/pdf'] },
  },
  watermark: {
    summary: 'Watermark a PDF (Web Application)',
    operationId: 'toolWatermarkInternal',
    description: `Applies text or image watermarks across PDF document pages. Runs the code of the \`pdf.watermark\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to watermark.',
    options: 'JSON with text, fontSize, fontColor, fontFamily, opacity, rotation, position, layer, pages.',
    answer: { description: 'The watermarked PDF.', mediaTypes: ['application/pdf'] },
  },
  'extract-pages': {
    summary: 'Extract PDF Pages (Web Application)',
    operationId: 'toolExtractPagesInternal',
    description: `Extracts specified pages from one PDF into a single PDF. Runs the code of the \`pdf.extract-pages\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to extract pages from.',
    options: 'JSON with pages specification (e.g. "1-3,5").',
    answer: { description: 'The extracted PDF.', mediaTypes: ['application/pdf'] },
  },
  'delete-pages': {
    summary: 'Delete PDF Pages (Web Application)',
    operationId: 'toolDeletePagesInternal',
    description: `Removes specified pages from one PDF document. Runs the code of the \`pdf.delete-pages\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to delete pages from.',
    options: 'JSON with pages specification to remove.',
    answer: { description: 'The trimmed PDF.', mediaTypes: ['application/pdf'] },
  },
  'sign-pdf': {
    summary: 'Sign a PDF (Web Application)',
    operationId: 'toolSignPdfInternal',
    description: `Applies an ISO 32000-1 / PAdES detached digital signature to a PDF using uploaded PKCS#12 or PEM credentials without storing private keys. Runs \`pdf.sign\`. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to sign.',
    options: 'JSON under `sign` with `p12Base64` or `certificatePem`+`privateKeyPem`, optional `passphrase`, metadata, and visible badge options (`page`, `x`, `y`, `width`, `height`, `text`, `fontSize`, `borderColor`, `backgroundColor`).',
    answer: { description: 'The signed PDF.', mediaTypes: ['application/pdf'] },
  },
  'redact-pdf': {
    summary: 'Redact a PDF (Web Application)',
    operationId: 'toolRedactPdfInternal',
    description: `Permanently excises matched patterns, presets, or regions from a PDF. Runs \`pdf.redact\`. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to redact.',
    options: 'JSON under `redact` with `patterns`, `preset` (`pii` or `strict`), or `regions`, plus optional `pages`, `caseSensitive`, `color`, `overlayText` (max 64 chars), `mode`, `dpi` (150-300), and `stripMetadata`.',
    answer: { description: 'The redacted PDF.', mediaTypes: ['application/pdf'] },
  },
  'edit-metadata': {
    summary: 'Edit File Metadata (Web Application)',
    operationId: 'toolEditMetadataInternal',
    description: `Rewrites metadata fields in supported PDF, image, and media containers cleanly. Runs \`metadata.write\`. ${TOOL_RUN_NOTE}`,
    files: 'One supported file (PDF, JPG, PNG, WebP, TIFF, MP4, MP3).',
    options: 'JSON under `metadata.set` mapping field names (Title, Author, Subject, Keywords, Artist, Copyright, Description) to values.',
    answer: {
      description: 'The updated file with rewritten metadata.',
      mediaTypes: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/tiff', 'video/mp4', 'audio/mpeg'],
    },
  },
  'create-thumbnail': {
    summary: 'Create a Thumbnail (Web Application)',
    operationId: 'toolCreateThumbnailInternal',
    description: `Renders a resized PNG, JPG, or WebP thumbnail from an image, video frame, or document page. Runs \`thumbnail\`. ${TOOL_RUN_NOTE}`,
    files: 'One image, video, or convertible document file.',
    options: 'JSON under `thumbnail` with `format` (`png`, `jpg`, `webp`), `width`, `height`, `fit`, `page`, and `at`.',
    answer: { description: 'The generated thumbnail image.', mediaTypes: ['image/png', 'image/jpeg', 'image/webp'] },
  },
  'reorder-pages': {
    summary: 'Reorder PDF Pages (Web Application)',
    operationId: 'toolReorderPagesInternal',
    description: `Reorders pages of one PDF document cleanly. Runs the code of the \`pdf.reorder-pages\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to reorder.',
    options: 'JSON under `reorder` with `order` (e.g. "3,1,2").',
    answer: { description: 'The reordered PDF.', mediaTypes: ['application/pdf'] },
  },
  'media-package': {
    summary: 'Package Media for HLS or DASH (Web Application)',
    operationId: 'toolMediaPackageInternal',
    description: `Packages one video or audio file into HLS or MPEG-DASH segments and playlists inside a ZIP archive. Runs \`media.package\`. ${TOOL_RUN_NOTE}`,
    files: 'One supported video or audio file.',
    options: 'JSON under `packaging` with `format` (`hls` or `dash`), optional `segmentSeconds` (integer 2..10), `segmentType`, `videoCodec`, and `audioCodec`.',
    answer: { description: 'A ZIP archive holding the playlist or manifest and segments.', mediaTypes: ['application/zip'] },
  },
  'resize-image': {
    summary: 'Resize an Image (Web Application)',
    operationId: 'toolResizeImageInternal',
    description: `Resizes one raster image to the requested width and height using the conversion image pipeline. Runs the \`convert\` task with the image size options. ${TOOL_RUN_NOTE}`,
    files: 'One PNG, JPG, JPEG, WebP, TIFF, BMP, GIF, or AVIF image.',
    options: 'JSON under `resize` with `width`, `height`, and `fit` (`cover`, `contain`, `fill`, `inside`, or `outside`); at least one side is required.',
    answer: {
      description: 'The resized image in its source format.',
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/bmp', 'image/gif', 'image/avif'],
    },
  },
  'crop-image': {
    summary: 'Crop an Image (Web Application)',
    operationId: 'toolCropImageInternal',
    description: `Crops one raster image to the requested width and height. Supports optional explicit pixel coordinates (\`left\` and \`top\`) validated fail-closed against image bounds, or \`fit: 'cover'\` gravity/strategy \`position\` (\`center\`, \`north\`, \`northeast\`, \`east\`, \`southeast\`, \`south\`, \`southwest\`, \`west\`, \`northwest\`, \`entropy\`, \`attention\`), defaulting to centered cover crop when omitted. ${TOOL_RUN_NOTE}`,
    files: 'One PNG, JPG, JPEG, WebP, TIFF, BMP, GIF, or AVIF image.',
    options: 'JSON under `crop` with required `width` and `height` in pixels, plus either both `left` and `top` (non-negative pixel offsets) or `position` (`center`, `north`, `northeast`, `east`, `southeast`, `south`, `southwest`, `west`, `northwest`, `entropy`, `attention`).',
    answer: {
      description: 'The cropped image in its source format.',
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/bmp', 'image/gif', 'image/avif'],
    },
  },
  'remove-exif': {
    summary: 'Remove EXIF Metadata from an Image (Web Application)',
    operationId: 'toolRemoveExifInternal',
    description: `Rewrites one raster image without EXIF, XMP, colour profile, or other embedded metadata. Runs the \`convert\` task with \`stripMetadata\`. ${TOOL_RUN_NOTE}`,
    files: 'One PNG, JPG, JPEG, WebP, TIFF, TIF, or AVIF image.',
    options: 'No options are required.',
    answer: {
      description: 'The image without embedded metadata in its source format.',
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/tiff', 'image/avif'],
    },
  },
  'trim-video': {
    summary: 'Trim a Video (Web Application)',
    operationId: 'toolTrimVideoInternal',
    description: `Trims one video between a start and end timestamp and writes it in its source container. Runs the media \`convert\` task with the trim options. ${TOOL_RUN_NOTE}`,
    files: 'One MP4, WebM, MOV, MKV, AVI, M4V, FLV, or WMV video.',
    options: 'JSON under `trim` with `start` and/or `end` timestamps (for example `"00:00:05"` or seconds).',
    answer: {
      description: 'The trimmed video in its source format.',
      mediaTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/x-msvideo', 'video/x-m4v', 'video/x-flv', 'video/x-ms-wmv'],
    },
  },
  'trim-audio': {
    summary: 'Trim Audio (Web Application)',
    operationId: 'toolTrimAudioInternal',
    description: `Trims one audio file between a start and end timestamp and writes it in its source format. Runs the media \`convert\` task with the trim options. ${TOOL_RUN_NOTE}`,
    files: 'One MP3, AAC, WAV, FLAC, M4A, OGG, Opus, WMA, or AIFF audio file.',
    options: 'JSON under `trim` with `start` and/or `end` timestamps (for example `"00:00:05"` or seconds).',
    answer: {
      description: 'The trimmed audio file in its source format.',
      mediaTypes: ['audio/mpeg', 'audio/aac', 'audio/wav', 'audio/flac', 'audio/mp4', 'audio/ogg', 'audio/opus', 'audio/x-ms-wma', 'audio/x-aiff'],
    },
  },
  'extract-audio': {
    summary: 'Extract Audio from Video or Audio (Web Application)',
    operationId: 'toolExtractAudioInternal',
    description: `Extracts the audio track of one video or audio file into the requested audio format. Runs the media \`convert\` task. ${TOOL_RUN_NOTE}`,
    files: 'One supported video or audio file.',
    options: 'JSON under `extractAudio` with `format` (`aac`, `aiff`, `flac`, `m4a`, `mp3`, `ogg`, `opus`, `wav`, or `wma`); MP3 by default.',
    answer: {
      description: 'The extracted audio file in the requested format.',
      mediaTypes: ['audio/aac', 'audio/x-aiff', 'audio/flac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/opus', 'audio/wav', 'audio/x-ms-wma'],
    },
  },
  'watermark-image': {
    summary: 'Watermark an Image (Web Application)',
    operationId: 'toolWatermarkImageInternal',
    description: `Overlays a text or PNG/JPEG image watermark onto one raster image (PNG, JPG, WebP, TIFF, TIF). Runs \`watermark\`. ${TOOL_RUN_NOTE}`,
    files: 'One PNG, JPG, JPEG, WebP, TIFF, or TIF image.',
    options: 'JSON under `watermark` with text or image overlay settings, opacity, scale, rotation, and position.',
    answer: { description: 'The watermarked image.', mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/tiff'] },
  },
  'watermark-video': {
    summary: 'Watermark a Video (Web Application)',
    operationId: 'toolWatermarkVideoInternal',
    description: `Overlays a text or PNG/JPEG image watermark onto one video file (MP4, WebM, MOV, MKV). Runs \`watermark\`. ${TOOL_RUN_NOTE}`,
    files: 'One MP4, WebM, MOV, or MKV video.',
    options: 'JSON under `watermark` with text or image overlay settings, opacity, scale, rotation, and position.',
    answer: { description: 'The watermarked video.', mediaTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska'] },
  },
  'page-numbers': {
    summary: 'Stamp Page Numbers onto a PDF (Web Application)',
    operationId: 'toolPageNumbersInternal',
    description: `Stamps formatted page numbers onto selected or all pages of one PDF via pdf-lib. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to stamp page numbers onto.',
    options: 'Optional JSON under `pageNumbers` (or top-level) with `position`, `format` (using `{n}` and `{total}`), `startNumber`, `fontSize` (6..72), `margin`, `color`, `pages`, and `password`.',
    answer: { description: 'The numbered PDF.', mediaTypes: ['application/pdf'] },
  },
  'repair-pdf': {
    summary: 'Repair a Damaged PDF (Web Application)',
    operationId: 'toolRepairPdfInternal',
    description: `Salvages and structurally rewrites a damaged PDF via sandboxed qpdf recovery, failing closed on non-PDF or unrecoverable corruption. ${TOOL_RUN_NOTE}`,
    files: 'The one damaged PDF to repair.',
    options: 'Optional JSON `{"password": "..."}` for password-protected PDFs.',
    answer: { description: 'The structurally repaired PDF.', mediaTypes: ['application/pdf'] },
  },
  'linearize-pdf': {
    summary: 'Linearize a PDF for Web Streaming (Web Application)',
    operationId: 'toolLinearizePdfInternal',
    description: `Rewrites one PDF for Fast Web View byte-range streaming via sandboxed qpdf \`--linearize\`. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to linearize.',
    options: 'Optional JSON `{"password": "..."}` for password-protected PDFs.',
    answer: { description: 'The linearized PDF.', mediaTypes: ['application/pdf'] },
  },
  'flatten-pdf': {
    summary: 'Flatten PDF Forms and Annotations (Web Application)',
    operationId: 'toolFlattenPdfInternal',
    description: `Flattens interactive AcroForm fields and non-link annotations into static page content while keeping hyperlinks intact. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to flatten.',
    options: 'Optional JSON `{"password": "..."}` for password-protected PDFs.',
    answer: { description: 'The flattened PDF.', mediaTypes: ['application/pdf'] },
  },
  'verify-pdf-signature': {
    summary: 'Verify PDF Digital Signatures (Web Application)',
    operationId: 'toolVerifyPdfSignatureInternal',
    description: `Verifies detached PKCS#7 / CMS digital signatures in one PDF using ByteRange validation and sandboxed OpenSSL CMS verification, returning a structured JSON report. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF whose digital signatures to verify.',
    options: 'No options are required.',
    answer: { description: 'The signature verification report.', jsonSchema: VERIFY_SIGNATURE_REPORT_SCHEMA },
  },
  'crop-pdf': {
    summary: 'Crop PDF Page Boxes (Web Application)',
    operationId: 'toolCropPdfInternal',
    description: `Crops PDF CropBox and MediaBox dimensions using margins or an explicit coordinate box, failing closed when cropped dimensions collapse to <= 0. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to crop.',
    options: 'JSON under `cropPdf` (or top-level) with margins (`top`, `right`, `bottom`, `left`) or explicit box (`x`, `y`, `width`, `height`), plus optional `pages` and `password`.',
    answer: { description: 'The cropped PDF.', mediaTypes: ['application/pdf'] },
  },
  'nup-pdf': {
    summary: 'Impose N-Up PDF Sheets (Web Application)',
    operationId: 'toolNupPdfInternal',
    description: `Imposes 2, 4, 6, or 9 source PDF pages onto each output sheet (A4 or Letter) with configurable orientation, margin, and optional cell border. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to impose.',
    options: 'Optional JSON under `nup` (or top-level) with `pagesPerSheet` (2 | 4 | 6 | 9), `orientation` ("auto" | "portrait" | "landscape"), `pageSize` ("a4" | "letter"), `margin`, `border`, and `password`.',
    answer: { description: 'The imposed N-up PDF.', mediaTypes: ['application/pdf'] },
  },
};

const TOOL_LISTING_SCHEMA = {
  type: 'object',
  required: ['success', 'entries'],
  properties: {
    success: { type: 'boolean', enum: [true] },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'size', 'mimeType', 'key', 'url'],
        properties: {
          name: { type: 'string', description: 'The leaf of the entry name, never a path.' },
          size: { type: 'integer' },
          mimeType: { type: 'string' },
          key: { type: 'string', description: 'The storage key of the extracted file.' },
          url: { type: 'string', description: 'The download URL of the extracted file.' },
        },
      },
    },
  },
};

const toolAnswer = (answer: ToolAnswer) => {
  const headers = { ...PROCESSING_TIME_RESPONSE_HEADERS, ...IDEMPOTENT_REPLAYED_RESPONSE_HEADERS };
  if ('listing' in answer) {
    return { description: answer.description, headers, content: { 'application/json': { schema: TOOL_LISTING_SCHEMA } } };
  }
  if ('jsonSchema' in answer) {
    return { description: answer.description, headers, content: { 'application/json': { schema: answer.jsonSchema } } };
  }
  return {
    description: answer.description,
    headers,
    content: Object.fromEntries(answer.mediaTypes.map((type) => [type, { schema: { type: 'string', format: 'binary' } }])),
  };
};

const WATERMARK_IMAGE_FIELD_SCHEMA = {
  type: 'string',
  format: 'binary',
  description: 'Optional PNG, JPEG, or WebP watermark overlay image (up to 5 MiB) for watermark tools.',
};

const toolPath = (tool: ApiTool) => {
  const doc = TOOL_DOCS[tool];
  return {
    post: {
      ...INTERNAL,
      summary: doc.summary,
      description: doc.description,
      operationId: doc.operationId,
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: multipartBody(
        {
          files: TOOL_FILES_PROPERTY(doc.files),
          options: { type: 'string', description: doc.options },
          ...(isWatermarkTool(tool) ? { watermarkImage: WATERMARK_IMAGE_FIELD_SCHEMA } : {}),
        },
        ['files']
      ),
      responses: {
        '200': toolAnswer(doc.answer),
        '400': createCodedErrorResponse(
          'A body that cannot be parsed, no file, the wrong number of files, a file that is empty, of another format or not what its extension says, a page range the document does not have, or options the tool refuses (the `code` names which).',
          ['multipart_required', 'file_required', 'empty_file', 'too_few_files', 'too_many_files', 'unsupported_input', 'spoofed_file', 'invalid_options', 'invalid_pages', 'unsafe_archive', 'malformed_input']
        ),
        '401': createProblemResponse('Authentication required.'),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${WEB_SINGLE_REQUEST_LIMIT_DESCRIPTION} Or a file over the plan limit (with \`plan\`, \`sizeBytes\` and \`limitBytes\`), or an unpacked archive larger than the answer carries (\`code\` "input_over_limit").`),
        '415': createCodedErrorResponse('The body is not `multipart/form-data`.', ['multipart_required']),
        '422': createCodedErrorResponse('A PDF or an archive that is intact but encrypted, or an archive whose entry names collide.', ['encrypted_input', 'password_required', 'archive_entry_collision', 'unsupported_method']),
        '429': createTooManyRequestsResponse(''),
        '499': createProblemResponse(CLIENT_CLOSED_DESCRIPTION),
        '500': createErrorResponse('A fault of the server.'),
        '503': createProblemResponse('The quota store is offline (problem type `' + PROBLEM_TYPE_BASE + 'service-unavailable`, no `code`, `Retry-After` 5). The run is not charged.'),
        '504': createProblemResponse(JOB_TIMEOUT_DESCRIPTION),
      },
    },
  };
};

const toolPaths = Object.fromEntries(ALL_API_TOOLS.map((tool) => [`/api/tools/${tool}`, toolPath(tool)]));

/** Internal web-tool and BYOS browser-picker OpenAPI paths (marked `x-internal`). */
export const internalToolPaths = {
  '/api/tools/jobs': {
    post: {
      ...INTERNAL,
      summary: 'Submit Async Tool Job',
      description: 'Accepts multipart-uploaded storage keys (for >64 MiB files) or multipart/form-data and dispatches an asynchronous tool job.',
      operationId: 'createToolJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['tool', 'files'],
              properties: {
                tool: { type: 'string', description: 'The web tool name.' },
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['key', 'name'],
                    properties: {
                      key: { type: 'string', description: 'Completed multipart upload storage key.' },
                      name: { type: 'string', description: 'Original filename.' },
                    },
                  },
                },
                options: { type: 'object', additionalProperties: true, description: 'Tool options.' },
              },
            },
          },
          ...multipartBody(
            {
              files: TOOL_FILES_PROPERTY('Files for the tool job.'),
              tool: { type: 'string', description: 'The web tool name.' },
              options: { type: 'string', description: 'JSON stringified tool options.' },
              watermarkImage: WATERMARK_IMAGE_FIELD_SCHEMA,
            },
            ['files', 'tool']
          ).content,
        },
      },
      responses: {
        '201': createJsonResponse('Tool job queued.', {
          success: { type: 'boolean' },
          id: { type: 'string' },
          jobId: { type: 'string' },
          status: { type: 'string', enum: ['queued'] },
          statusUrl: { type: 'string' },
        }),
        '400': createErrorResponse('Invalid request.'),
        '401': createProblemResponse('Unauthorized.'),
        '413': createProblemResponse('Payload too large.'),
        '415': createErrorResponse('Unsupported media type.'),
        '429': createTooManyRequestsResponse(''),
        '500': createErrorResponse('Server error.'),
        '503': createProblemResponse('Queue or worker pool unavailable.'),
      },
    },
  },
  '/api/tools/jobs/{id}': {
    get: {
      ...INTERNAL,
      summary: 'Get Tool Job Status',
      description: 'Returns the status and result of an async tool job.',
      operationId: 'getToolJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:read'),
      parameters: [createPathParameter('id', 'Job identifier.')],
      responses: {
        '200': createJsonResponse('Tool job state.', {
          success: { type: 'boolean' },
          id: { type: 'string' },
          status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed', 'cancelled'] },
          progress: { type: 'number' },
          result: { type: 'object' },
          toolResult: { type: 'object' },
          error: { type: 'string' },
        }),
        '401': createProblemResponse('Unauthorized.'),
        '404': createErrorResponse('Job not found.'),
        '500': createErrorResponse('Server error.'),
      },
    },
    delete: {
      ...INTERNAL,
      summary: 'Cancel Tool Job',
      description: 'Cancels an in-flight tool job.',
      operationId: 'cancelToolJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      parameters: [createPathParameter('id', 'Job identifier.')],
      responses: {
        '200': createJsonResponse('Tool job cancelled.', {
          success: { type: 'boolean' },
          message: { type: 'string' },
        }),
        '401': createErrorResponse('Unauthorized.'),
        '404': createErrorResponse('Job not found.'),
        '500': createErrorResponse('Server error.'),
      },
    },
  },
  '/api/storage/byos/list': {
    post: {
      ...INTERNAL,
      summary: 'List Saved Cloud Storage Files (Web Application)',
      description: 'Lists up to 100 files under a user-owned saved BYOS storage credential for the web file picker.',
      operationId: 'listByosStorageInternal',
      security: requireScope('credentials:read'),
      requestBody: jsonBody(
        {
          credentialId: { type: 'string', maxLength: 128, description: 'Saved storage credential reference owned by the caller.' },
          prefix: { type: 'string', maxLength: 512, description: 'Optional prefix or remote directory.' },
          maxFiles: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum entries to return (default 100).' },
        },
        ['credentialId']
      ),
      responses: {
        '200': createJsonResponse('Listed files.', {
          success: { type: 'boolean' },
          provider: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              required: ['key', 'size'],
              properties: {
                key: { type: 'string' },
                size: { type: 'integer' },
              },
            },
          },
        }),
        '400': createProblemResponse('Invalid JSON, credentialId, prefix, or unsupported HTTP credential.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('API key lacks required scope "credentials:read" or outbound connection blocked (SSRF protection).'),
        '404': createProblemResponse('Saved storage credential not found.'),
        '429': createTooManyRequestsResponse(CONCURRENCY_LIMIT_NOTE),
        '500': createProblemResponse('Failed to access saved cloud storage.'),
        '502': createProblemResponse('Remote storage service error.'),
        '503': createProblemResponse('Credential vault unavailable.'),
        '504': createProblemResponse('Remote storage request timed out.'),
      },
    },
  },
  '/api/storage/byos/import': {
    post: {
      ...INTERNAL,
      summary: 'Import Saved Cloud Storage File (Web Application)',
      description: 'Streams one file from a user-owned saved BYOS storage credential under strict byte bounds for the web workbench.',
      operationId: 'importByosStorageInternal',
      security: requireScope('credentials:read'),
      requestBody: jsonBody(
        {
          credentialId: { type: 'string', maxLength: 128, description: 'Saved storage credential reference owned by the caller.' },
          key: { type: 'string', maxLength: 1024, description: 'Remote object key or file path.' },
        },
        ['credentialId', 'key']
      ),
      responses: {
        '200': {
          ...createDynamicBinaryResponse('Imported remote file bytes.'),
          headers: {
            'Content-Disposition': { schema: { type: 'string' } },
            'X-Filename': { schema: { type: 'string' } },
          },
        },
        '400': createProblemResponse('Invalid JSON, credentialId, remote key, empty remote file, or unsupported HTTP credential.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('API key lacks required scope "credentials:read" or outbound connection blocked (SSRF protection).'),
        '404': createProblemResponse('Saved storage credential or remote file not found.'),
        '413': createProblemResponse('Remote file exceeds the browser import or plan file size limit.'),
        '429': createTooManyRequestsResponse(CONCURRENCY_LIMIT_NOTE),
        '500': createProblemResponse('Failed to access saved cloud storage.'),
        '502': createProblemResponse('Remote storage service error.'),
        '503': createProblemResponse('Credential vault or storage unavailable.'),
        '504': createProblemResponse('Remote storage request timed out.'),
      },
    },
  },
  '/api/tools/edit-metadata/inspect': {
    post: {
      ...INTERNAL,
      summary: 'Inspect Editable File Metadata (Web Application)',
      description: 'Reads editable metadata fields from one uploaded file so `/edit-metadata` can prefill its form without charging credits.',
      operationId: 'inspectEditMetadataInternal',
      security: ANONYMOUS_OR_SCOPE('convert:read'),
      requestBody: multipartBody(
        {
          file: { type: 'string', format: 'binary', description: 'One supported metadata container file.' },
        },
        ['file']
      ),
      responses: {
        '200': {
          ...createJsonResponse('Editable metadata fields extracted from the file.', {
            success: { type: 'boolean' },
            fields: { type: 'object', additionalProperties: { type: 'string' } },
          }),
          headers: { ...PROCESSING_TIME_RESPONSE_HEADERS },
        },
        '400': createCodedErrorResponse('Malformed multipart body, missing/empty/unsupported/spoofed file.', [
          'multipart_required',
          'file_required',
          'empty_file',
          'unsupported_input',
          'spoofed_file',
        ]),
        '401': createProblemResponse('Authentication required.'),
        '413': createProblemResponse(PLAN_FILE_LIMIT_DESCRIPTION),
        '415': createCodedErrorResponse('The body is not `multipart/form-data`.', ['multipart_required']),
        '429': createTooManyRequestsResponse(CONCURRENCY_LIMIT_NOTE),
        '500': createProblemResponse('Failed to read metadata from the file.'),
        '504': createProblemResponse(JOB_TIMEOUT_DESCRIPTION),
      },
    },
  },
  ...toolPaths,
};
