import {
  CONVERT_FORM_PROPERTIES,
  CONVERT_OPTIONS_DESCRIPTION,
  PDFA_ENGINE_NOTE,
  PDFA_PROBLEM_DESCRIPTION,
  createPdfaProblemResponse,
  INPUT_PIXEL_LIMIT_DESCRIPTION,
  PUBLIC_ACCESS,
  SESSION_ONLY,
  createCodedErrorResponse,
  createCodedPdfaProblemResponse,
  createCodedProblemResponse,
  createTooManyRequestsResponse,
  V1_CONVERT_CODES,
  createErrorResponse,
  createJsonResponse,
  createPathParameter,
  createProblemResponse,
  multipartBody,
  requireScope,
  FRAME_RESPONSE_HEADERS,
  CONVERSION_WARNINGS_RESPONSE_HEADERS,
  DROPPED_STREAMS_RESPONSE_HEADERS,
  CLIENT_CLOSED_DESCRIPTION,
  CONCURRENCY_LIMIT_NOTE,
  JOB_TIMEOUT_DESCRIPTION,
  DECODE_LIMIT_DESCRIPTION,
  LENGTH_REQUIRED_DESCRIPTION,
  PLAN_FILE_LIMIT_DESCRIPTION,
  WEB_SINGLE_REQUEST_LIMIT_DESCRIPTION,
} from '../shared';
import { ENGINE_UNAVAILABLE_PROBLEM_TYPE } from '@/lib/api/problem-details';
import { formatBytes } from '@/lib/format-bytes';
import { MAX_EXTRACTED_BYTES, MAX_EXTRACTED_ENTRIES, MAX_TOOL_FILES, MAX_TOOL_OPTIONS_CHARS, MAX_TOOL_OUTPUT_BYTES, WEB_TOOLS, type WebTool } from '@/lib/tools/tool-names';
import { INLINE_JOB_PAYLOAD_MAX_BYTES, SINGLE_REQUEST_FILE_MAX_BYTES } from '@/lib/plan-limits';
import type { ConversionRefusalCode, UrlImportErrorCode } from '@/lib/refusal-codes';
import { PROBLEM_TYPE_BASE } from '@/lib/refusal-codes';
import { CLIENT_ERROR_KINDS, CLIENT_ERROR_MAX_BODY_BYTES, MAX_MESSAGE_CHARS, MAX_NAME_CHARS, MAX_PATH_CHARS, MAX_STACK_CHARS } from '@/lib/client-errors/report';

/**
 * The codes `POST /api/convert` answers with, by status: the request's own, and the `refusalCode` of the error a conversion
 * threw, which the route answers 422 for an intact file it cannot read or an archive it cannot open, and 400 for any other
 * conversion error (src/app/api/convert/route.ts).
 */
const CONVERT_CODES = {
  400: [
    'multipart_required', 'file_required', 'empty_file', 'target_required', 'unknown_format', 'invalid_options', 'unsupported_pair',
    'spoofed_file', 'option_not_supported', 'invalid_pages', 'malformed_input', 'unsafe_archive', 'unsupported_input',
    'input_over_limit', 'conversion_failed',
  ],
  422: [
    'invalid_pages', 'encrypted_input', 'password_required', 'invalid_password', 'unsupported_method', 'unsupported_input',
    'malformed_input', 'empty_file', 'archive_entry_collision', 'missing_volume', 'option_not_supported', 'timeout',
    'input_over_limit', 'conversion_failed', 'engine_not_offered', 'engine_version_unavailable',
    'metadata_write_unsupported', 'metadata_field_invalid', 'capture_target_blocked', 'capture_failed', 'capture_unavailable',
    'pdf_postprocess_failed',
  ],
  503: ['engine_unavailable'],
} as const satisfies Record<number, readonly ConversionRefusalCode[]>;

/** The codes `POST /api/fetch-url` answers with, by status (src/app/api/fetch-url/route.ts). */
const URL_IMPORT_CODES = {
  400: ['invalid_json', 'url_required', 'invalid_url', 'unsupported_scheme', 'remote_error'],
  502: ['redirect_without_location', 'too_many_redirects', 'invalid_redirect', 'fetch_failed', 'remote_error', 'empty_body'],
} as const satisfies Record<number, readonly UrlImportErrorCode[]>;

/**
 * Routes that serve the web application. They are documented for completeness and
 * marked `x-internal` so generated SDKs and public reference docs leave them out.
 */

const INTERNAL = { 'x-internal': true };

const ENGINE_UNAVAILABLE_DESCRIPTION = `The pair needs a native engine that is not installed on this deployment (problem type \`${ENGINE_UNAVAILABLE_PROBLEM_TYPE}\`).${PDFA_ENGINE_NOTE}`;
const PAYLOAD_LIMIT_DESCRIPTION = `${WEB_SINGLE_REQUEST_LIMIT_DESCRIPTION} ${DECODE_LIMIT_DESCRIPTION}`;

const ANONYMOUS_OR_SCOPE = (scope: string) => [...requireScope(scope), {}];

const HEALTH_COMPONENT_SCHEMA = {
  type: 'object',
  required: ['status', 'required'],
  properties: {
    status: { type: 'string', enum: ['ok', 'failed', 'not_configured'] },
    required: {
      type: 'boolean',
      description: 'True for components whose failure makes the service unhealthy (redis, storage); false for advisory native tools.',
    },
    reason: { type: 'string', enum: ['timeout', 'unreachable', 'missing', 'not_writable', 'misconfigured'] },
    driver: { type: 'string', enum: ['local', 'oci', 's3'], description: 'Storage only: the configured driver.' },
  },
};

const healthResponse = (description: string) =>
  createJsonResponse(description, {
    status: { type: 'string', enum: ['healthy', 'unhealthy'] },
    checkedAt: { type: 'string', format: 'date-time', description: 'Admin view only: when the probes ran.' },
    components: {
      type: 'object',
      description: 'Admin view only: one entry per probed component (redis, storage and each native tool).',
      additionalProperties: HEALTH_COMPONENT_SCHEMA,
    },
  });

const binaryResponse = (description: string, mediaType = 'application/octet-stream') => ({
  description,
  content: { [mediaType]: { schema: { type: 'string', format: 'binary' } } },
});

const jsonBody = (properties: Record<string, unknown>, required: string[]) => ({
  required: true,
  content: { 'application/json': { schema: { type: 'object', required, properties } } },
});

const localeProperty = { type: 'string', enum: ['en', 'ko', 'es', 'de', 'fr'], description: 'Language of the mail.' };
const tokenProperty = { type: 'string', description: 'The token in the fragment of the mailed link.' };
const opaqueAccepted = (description: string) => createJsonResponse(description, { success: { type: 'boolean' } });
const mailUnavailable = createCodedErrorResponse('Mail is not configured on this server.', ['mail_unavailable']);
const mailRateLimited = {
  ...createProblemResponse('Too many requests for mail links (problem type `rate-limited`, `code` "mail_rate_limited", the wait in `retryAfterSeconds`); see `Retry-After`.'),
  headers: { 'Retry-After': { schema: { type: 'integer' } } },
};

const credentialsBody = (extra: Record<string, unknown> = {}) => ({
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8, maxLength: 1024 },
          ...extra,
        },
      },
    },
  },
});

const sessionCookieHeader = {
  'Set-Cookie': { schema: { type: 'string' }, description: 'HttpOnly session cookie.' },
};

const sessionUserResponse = (description: string) => ({
  ...createJsonResponse(description, {
    success: { type: 'boolean' },
    user: { type: 'object' },
  }),
  headers: sessionCookieHeader,
});

const redirectResponse = (description: string) => ({
  description,
  headers: { Location: { schema: { type: 'string' } } },
});

const openApiDocumentResponse = {
  '200': {
    description: 'OpenAPI 3.1 document.',
    content: { 'application/json': { schema: { type: 'object' } } },
  },
};

/** The 429 of `/api/fetch-url`: a problem that names the refusal of the byte budget and the bytes it is about. */
const linkImportBudgetResponse = (description: string) => {
  const schema = {
    allOf: [
      { $ref: '#/components/schemas/ProblemDetails' },
      {
        type: 'object',
        properties: {
          refusal: { type: 'string', enum: ['daily-bytes', 'larger-than-left'], description: 'Which bound of the byte budget refused the import.' },
          limitBytes: { type: 'integer', description: 'The bytes the caller may bring in each UTC day.' },
          leftBytes: { type: 'integer', description: 'With `larger-than-left`: the bytes the day had left.' },
          plan: { type: 'string', description: 'The plan of an account.' },
        },
      },
    ],
  };
  return { description, content: { 'application/problem+json': { schema }, 'application/json': { schema } } };
};

const TOOL_RUN_NOTE = `One run costs 1 credit whatever the number of files, plus 1 credit for every started minute of processing beyond the first, charged only when the run succeeds. Anonymous callers meet the same rate limit, concurrency limit and daily credits as \`POST /api/convert\`. The \`options\` field is at most ${MAX_TOOL_OPTIONS_CHARS} characters and only the keys named here are read; the file answered is at most ${formatBytes(MAX_TOOL_OUTPUT_BYTES)}. A run stopped by its deadline or a disconnect keeps its concurrency slot until the work has ended.`;

const TOOL_FILES_PROPERTY = (description: string) => ({
  type: 'array',
  items: { type: 'string', format: 'binary' },
  description: `${description} Up to ${formatBytes(SINGLE_REQUEST_FILE_MAX_BYTES)} in total, the most one request carries.`,
});

/** What a tool answers with: the media types of the file, or the JSON listing of an unpacked archive. */
type ToolAnswer = { description: string; mediaTypes: string[] } | { description: string; listing: true };

/** What each web tool takes and answers, in the order of `WEB_TOOLS`. */
const TOOL_DOCS: Record<WebTool, { summary: string; operationId: string; description: string; files: string; options: string; answer: ToolAnswer }> = {
  merge: {
    summary: 'Merge PDFs (Web Application)',
    operationId: 'toolMergeInternal',
    description: `Joins 2 to ${MAX_TOOL_FILES} PDF files, in the order sent, into one PDF. Runs the code of the \`merge\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The PDF files to merge, in order.',
    options: 'Unused.',
    answer: { description: 'The merged PDF.', mediaTypes: ['application/pdf'] },
  },
  'archive-create': {
    summary: 'Create an Archive (Web Application)',
    operationId: 'toolArchiveCreateInternal',
    description: `Packs 1 to ${MAX_TOOL_FILES} files into one archive. Files of one name are kept apart by renaming. Runs the code of the \`archive.create\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The files to pack.',
    options: 'JSON `{"format": "zip" | "7z" | "tar" | "tar.gz"}`; ZIP by default.',
    answer: { description: 'The archive, in the format asked for.', mediaTypes: ['application/zip', 'application/x-7z-compressed', 'application/gzip'] },
  },
  'archive-extract': {
    summary: 'Extract an Archive (Web Application)',
    operationId: 'toolArchiveExtractInternal',
    description: `Unpacks one ZIP, 7Z, RAR, TAR or TAR.GZ archive and lists its files as JSON \`{ "entries": [{ "name", "size", "mimeType", "data" }] }\`, \`data\` being the base64 of the bytes. Each name is the leaf of the entry, never a path, and two of one name are kept apart. At most ${MAX_EXTRACTED_ENTRIES} files and ${formatBytes(MAX_EXTRACTED_BYTES)} in total are listed; the limits of the job graph on the unpacked size and its ratio to the archive apply. Runs the code of the \`archive.extract\` job graph node. ${TOOL_RUN_NOTE}`,
    files: 'The one archive to unpack.',
    options: 'Unused.',
    answer: { description: 'The files of the archive.', listing: true },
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
    options: 'JSON `{"rotate": {"rotation": 90 | 180 | 270, "pages": "1-3,5"}}`; every page when `pages` is left out.',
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
    options: 'JSON with text, fontSize, fontColor, opacity, rotation, position, layer, pages.',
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
    options: 'JSON under `sign` with `p12Base64` or `certificatePem`+`privateKeyPem`, optional `passphrase`, metadata, and visible badge options.',
    answer: { description: 'The signed PDF.', mediaTypes: ['application/pdf'] },
  },
  'redact-pdf': {
    summary: 'Redact a PDF (Web Application)',
    operationId: 'toolRedactPdfInternal',
    description: `Permanently excises matched patterns, presets, or regions from a PDF. Runs \`pdf.redact\`. ${TOOL_RUN_NOTE}`,
    files: 'The one PDF to redact.',
    options: 'JSON under `redact` with `patterns`, `preset` (`pii` or `strict`), optional `pages`, `caseSensitive`, and `stripMetadata`.',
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
    options: 'JSON under `packaging` with `format` (`hls` or `dash`), optional `segmentSeconds`, `segmentType`, `videoCodec`, and `audioCodec`.',
    answer: { description: 'A ZIP archive holding the playlist or manifest and segments.', mediaTypes: ['application/zip'] },
  },
  'watermark-image': {
    summary: 'Watermark an Image (Web Application)',
    operationId: 'toolWatermarkImageInternal',
    description: `Overlays a text or PNG/JPEG image watermark onto one raster image (PNG, JPG, WebP, TIFF). Runs \`watermark\`. ${TOOL_RUN_NOTE}`,
    files: 'One PNG, JPG, JPEG, WebP, or TIFF image.',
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
        required: ['name', 'size', 'mimeType'],
        properties: {
          name: { type: 'string', description: 'The leaf of the entry name, never a path.' },
          size: { type: 'integer' },
          mimeType: { type: 'string' },
          data: { type: 'string', format: 'byte', description: 'The bytes of the file, base64.' },
          url: { type: 'string', description: 'The download URL of the extracted file.' },
          key: { type: 'string', description: 'The storage key of the extracted file.' },
        },
      },
    },
  },
};

const toolAnswer = (answer: ToolAnswer) => {
  if ('listing' in answer) {
    return { description: answer.description, content: { 'application/json': { schema: TOOL_LISTING_SCHEMA } } };
  }
  return {
    description: answer.description,
    content: Object.fromEntries(answer.mediaTypes.map((type) => [type, { schema: { type: 'string', format: 'binary' } }])),
  };
};

const toolPath = (tool: WebTool) => {
  const doc = TOOL_DOCS[tool];
  return {
    post: {
      ...INTERNAL,
      summary: doc.summary,
      description: doc.description,
      operationId: doc.operationId,
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: multipartBody(
        { files: TOOL_FILES_PROPERTY(doc.files), options: { type: 'string', description: doc.options } },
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

const toolPaths = Object.fromEntries(WEB_TOOLS.map((tool) => [`/api/tools/${tool}`, toolPath(tool)]));

export const internalPaths = {
  '/api/account/files': {
    get: {
      ...INTERNAL,
      summary: 'List Account Files',
      description: 'Lists the caller\'s retained conversion outputs with their remaining lifetime.',
      operationId: 'listAccountFiles',
      security: requireScope('storage:download'),
      responses: {
        '200': createJsonResponse('Retained files.', {
          success: { type: 'boolean' },
          files: { type: 'array', items: { type: 'object' } },
        }),
        '401': createErrorResponse('Authentication required.'),
      },
    },
  },
  '/api/account/files/{id}': {
    delete: {
      ...INTERNAL,
      summary: 'Delete Account File',
      description: 'Deletes one of the caller\'s retained conversion outputs.',
      operationId: 'deleteAccountFile',
      security: requireScope('storage:download'),
      parameters: [createPathParameter('id', 'File record identifier.')],
      responses: {
        '200': createJsonResponse('File deleted.', { success: { type: 'boolean' }, message: { type: 'string' } }),
        '400': createErrorResponse('Missing identifier.'),
        '401': createErrorResponse('Authentication required.'),
        '404': createErrorResponse('File not found or owned by another user.'),
      },
    },
  },
  '/api/auth/email-verification': {
    get: {
      ...INTERNAL,
      summary: 'Get Email Verification State',
      description: 'Tells whether email verification is on and whether the address of the signed-in account is verified.',
      operationId: 'getEmailVerification',
      security: SESSION_ONLY,
      responses: {
        '200': createJsonResponse('Verification state.', { success: { type: 'boolean' }, enabled: { type: 'boolean' }, verified: { type: 'boolean' } }),
        '401': createErrorResponse('Authentication required.'),
      },
    },
  },
  '/api/auth/email-verification/resend': {
    post: {
      ...INTERNAL,
      summary: 'Resend Verification Mail',
      description: 'Mails the verification link again to the signed-in account. The answer is the same 202 whether or not a mail was sent (an account that is verified or has no password is not mailed).',
      operationId: 'resendEmailVerification',
      security: SESSION_ONLY,
      requestBody: { ...jsonBody({ locale: localeProperty }, []), required: false },
      responses: {
        '202': opaqueAccepted('Accepted.'),
        '400': createCodedErrorResponse('A client address the forwarding headers do not name.', ['client_address_unknown']),
        '401': createErrorResponse('Authentication required.'),
        '404': mailUnavailable,
        '429': mailRateLimited,
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid; see `Retry-After`.', ['client_ip_unconfigured']),
      },
    },
  },
  '/api/auth/email-verification/confirm': {
    post: {
      ...INTERNAL,
      summary: 'Confirm Email Address',
      description: 'Verifies the address with the token of the verification mail. The token works once and needs no session.',
      operationId: 'confirmEmailVerification',
      security: PUBLIC_ACCESS,
      requestBody: jsonBody({ token: tokenProperty }, ['token']),
      responses: {
        '200': opaqueAccepted('Address verified.'),
        '400': createCodedErrorResponse('Invalid JSON, a token that is not valid, expired or used, or a client address the forwarding headers do not name.', ['invalid_json', 'invalid_token', 'client_address_unknown']),
        '404': mailUnavailable,
        '429': mailRateLimited,
        '500': createErrorResponse('Verification failed on the server (fixed `error`, no `code`).'),
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid; see `Retry-After`.', ['client_ip_unconfigured']),
      },
    },
  },
  '/api/auth/google/url': {
    get: {
      ...INTERNAL,
      summary: 'Start OAuth Sign-In',
      description:
        'Returns the authorization URL and binds the OAuth state to the browser with an HttpOnly cookie. A sign-in that may create an account sends the accepted terms version; the state keeps it only when it is the version in force.',
      operationId: 'getOAuthAuthorizationUrl',
      security: PUBLIC_ACCESS,
      parameters: [
        { name: 'locale', in: 'query', required: false, schema: { type: 'string', enum: ['en', 'ko', 'es', 'de', 'fr'] }, description: 'Language the callback answers in.' },
        {
          name: 'acceptedTermsVersion',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Version (effective date) of the terms of service accepted on the sign-up form. Without the version in force, a Google account that has no FileFairy account yet is not created.',
        },
      ],
      responses: {
        '200': {
          ...createJsonResponse('Authorization URL.', { success: { type: 'boolean' }, url: { type: 'string' } }),
          headers: { 'Set-Cookie': { schema: { type: 'string' }, description: 'OAuth state cookie.' } },
        },
        '400': createCodedErrorResponse('An earlier version of the terms of service, sent by a page loaded before they changed: reload the page.', ['terms_outdated']),
        '503': createCodedErrorResponse('Google sign-in is not configured on this server.', ['oauth_unavailable']),
        '500': createErrorResponse('The authorization URL could not be made.'),
      },
    },
  },
  '/api/auth/google/callback': {
    get: {
      ...INTERNAL,
      summary: 'Complete OAuth Sign-In',
      description:
        'Verifies the OAuth state cookie, exchanges the code, and redirects to the dashboard with a session cookie, or to `/auth?error=...`. A Google account without a FileFairy account is created only when the state carries the terms version in force; otherwise the redirect goes to `/auth?tab=register&error=terms_required`, or `error=terms_outdated` when the terms changed during the sign-in.',
      operationId: 'completeOAuthSignIn',
      security: PUBLIC_ACCESS,
      parameters: [
        { name: 'code', in: 'query', required: false, schema: { type: 'string' } },
        { name: 'state', in: 'query', required: false, schema: { type: 'string' } },
      ],
      responses: {
        '307': redirectResponse('Redirect to the dashboard on success or to the sign-in page with an error code.'),
      },
    },
  },
  '/api/auth/login': {
    post: {
      ...INTERNAL,
      summary: 'Sign In',
      operationId: 'login',
      security: PUBLIC_ACCESS,
      requestBody: credentialsBody(),
      responses: {
        '200': sessionUserResponse('Signed in.'),
        '400': createCodedErrorResponse('Invalid JSON, missing credentials, or a client address the forwarding headers do not name.', ['invalid_json', 'missing_fields', 'client_address_unknown']),
        '401': createCodedErrorResponse('Invalid email address or password.', ['invalid_credentials']),
        '429': {
          ...createProblemResponse('Too many failed attempts (problem type `rate-limited`, `code` "login_locked", the wait in `retryAfterSeconds`); see `Retry-After`.'),
          headers: { 'Retry-After': { schema: { type: 'integer' } } },
        },
        '500': createErrorResponse('Sign-in failed on the server (fixed `error`, no `code`).'),
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid; see `Retry-After`.', ['client_ip_unconfigured']),
      },
    },
  },
  '/api/auth/logout': {
    post: {
      ...INTERNAL,
      summary: 'Sign Out',
      description: 'Revokes the current session token, if any, and clears the session cookie.',
      operationId: 'logout',
      security: PUBLIC_ACCESS,
      responses: {
        '200': {
          ...createJsonResponse('Signed out.', { success: { type: 'boolean' }, message: { type: 'string' } }),
          headers: sessionCookieHeader,
        },
      },
    },
  },
  '/api/auth/me': {
    get: {
      ...INTERNAL,
      summary: 'Get Current User',
      operationId: 'getCurrentUser',
      security: SESSION_ONLY,
      responses: {
        '200': createJsonResponse('The signed-in user, or `authenticated` false and a null `user` for a visitor without a session.', {
          success: { type: 'boolean' },
          authenticated: { type: 'boolean' },
          user: { type: 'object', nullable: true },
          paidPlansOnSale: { type: 'boolean', description: 'Whether the paid plans can be bought on this server (billing is configured).' },
        }),
      },
    },
  },
  '/api/auth/google': {
    get: {
      ...INTERNAL,
      summary: 'Get Google Sign-In State',
      description: 'Tells whether Google sign-in is on (a client id is configured).',
      operationId: 'getGoogleSignIn',
      security: PUBLIC_ACCESS,
      responses: {
        '200': createJsonResponse('Whether Google sign-in is on.', { success: { type: 'boolean' }, enabled: { type: 'boolean' } }),
      },
    },
  },
  '/api/auth/account': {
    delete: {
      ...INTERNAL,
      summary: 'Delete Account',
      description:
        'Permanently erases the signed-in account, API keys, webhooks, stored files, jobs and quota records after re-verifying credentials (`password` for password accounts, `confirmEmail` for OAuth accounts) and immediately canceling any active recurring subscription at the payment provider.',
      operationId: 'deleteAccount',
      security: SESSION_ONLY,
      requestBody: jsonBody(
        {
          confirm: { type: 'string', enum: ['DELETE'] },
          password: { type: 'string', minLength: 1, maxLength: 1024 },
          confirmEmail: { type: 'string', format: 'email' },
        },
        ['confirm']
      ),
      responses: {
        '200': {
          ...opaqueAccepted('Account erased.'),
          headers: sessionCookieHeader,
        },
        '400': createCodedErrorResponse(
          'Invalid JSON, missing confirmation or credentials, wrong confirmation email, or a client address the forwarding headers do not name.',
          ['invalid_json', 'missing_fields', 'invalid_email', 'client_address_unknown']
        ),
        '401': createCodedErrorResponse('Authentication required or invalid current password.', ['invalid_credentials']),
        '409': createErrorResponse('Active conversions were cancelled and are stopping; retry in a few seconds.'),
        '429': {
          ...createProblemResponse('Too many failed attempts (problem type `rate-limited`, `code` "login_locked", the wait in `retryAfterSeconds`); see `Retry-After`.'),
          headers: { 'Retry-After': { schema: { type: 'integer' } } },
        },
        '500': createErrorResponse('Account deletion failed on the server (fixed `error`, no `code`).'),
        '502': createCodedErrorResponse('Payment provider failed while canceling an active subscription.', ['billing_provider_failed']),
        '503': createCodedErrorResponse(
          'Auth store, billing configuration, or client-IP trust configuration is unavailable; see `Retry-After`.',
          ['auth_store_unavailable', 'billing_unavailable', 'client_ip_unconfigured']
        ),
      },
    },
  },
  '/api/auth/password-change': {
    post: {
      ...INTERNAL,
      summary: 'Change Password',
      description:
        'Changes the password of the signed-in password account after verifying its current password, revokes every earlier session (`sessionVersion`), and issues a fresh session cookie.',
      operationId: 'changePassword',
      security: SESSION_ONLY,
      requestBody: jsonBody(
        {
          currentPassword: { type: 'string', minLength: 1, maxLength: 1024 },
          newPassword: { type: 'string', minLength: 8, maxLength: 1024 },
        },
        ['currentPassword', 'newPassword']
      ),
      responses: {
        '200': {
          ...opaqueAccepted('Password changed.'),
          headers: sessionCookieHeader,
        },
        '400': createCodedErrorResponse(
          'Invalid JSON, missing passwords, new password length out of range, an account without password sign-in, or a client address the forwarding headers do not name.',
          ['invalid_json', 'missing_fields', 'password_length', 'invalid_credentials', 'client_address_unknown']
        ),
        '401': createCodedErrorResponse('Authentication required or incorrect current password.', ['invalid_credentials']),
        '404': createErrorResponse('Account not found.'),
        '429': {
          ...createProblemResponse('Too many failed attempts (problem type `rate-limited`, `code` "login_locked", the wait in `retryAfterSeconds`); see `Retry-After`.'),
          headers: { 'Retry-After': { schema: { type: 'integer' } } },
        },
        '500': createErrorResponse('Password change failed on the server (fixed `error`, no `code`).'),
        '503': createCodedErrorResponse(
          'Auth store or client-IP trust configuration is unavailable; see `Retry-After`.',
          ['auth_store_unavailable', 'client_ip_unconfigured']
        ),
      },
    },
  },
  '/api/auth/password-reset': {
    get: {
      ...INTERNAL,
      summary: 'Get Password Reset State',
      description: 'Tells whether password reset is on (mail is configured).',
      operationId: 'getPasswordReset',
      security: PUBLIC_ACCESS,
      responses: {
        '200': createJsonResponse('Whether password reset is on.', { success: { type: 'boolean' }, enabled: { type: 'boolean' } }),
      },
    },
  },
  '/api/auth/password-reset/request': {
    post: {
      ...INTERNAL,
      summary: 'Request Password Reset Mail',
      description: 'The answer is the same 202 and leaves after the same time whether or not the address has an account; only a verified password account is mailed a link.',
      operationId: 'requestPasswordReset',
      security: PUBLIC_ACCESS,
      requestBody: jsonBody({ email: { type: 'string', format: 'email' }, locale: localeProperty }, ['email']),
      responses: {
        '202': opaqueAccepted('Accepted, whether or not a mail was sent.'),
        '400': createCodedErrorResponse('Invalid JSON, an invalid email address, or a client address the forwarding headers do not name.', ['invalid_json', 'invalid_email', 'client_address_unknown']),
        '404': mailUnavailable,
        '429': mailRateLimited,
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid; see `Retry-After`.', ['client_ip_unconfigured']),
      },
    },
  },
  '/api/auth/password-reset/confirm': {
    post: {
      ...INTERNAL,
      summary: 'Set a New Password',
      description: 'Sets the password with the token of a reset mail, under the rules of registration. The token works once; every session of the account ends and the session cookie is cleared.',
      operationId: 'confirmPasswordReset',
      security: PUBLIC_ACCESS,
      requestBody: jsonBody({ token: tokenProperty, password: { type: 'string', minLength: 8, maxLength: 1024 } }, ['token', 'password']),
      responses: {
        '200': {
          ...opaqueAccepted('Password changed.'),
          headers: sessionCookieHeader,
        },
        '400': createCodedErrorResponse('Invalid JSON, a password length out of range, a token that is not valid, expired or used, or a client address the forwarding headers do not name.', ['invalid_json', 'password_length', 'invalid_token', 'client_address_unknown']),
        '404': mailUnavailable,
        '429': mailRateLimited,
        '500': createErrorResponse('Password reset failed on the server (fixed `error`, no `code`).'),
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid; see `Retry-After`.', ['client_ip_unconfigured']),
      },
    },
  },
  '/api/auth/register': {
    post: {
      ...INTERNAL,
      summary: 'Register Account',
      description:
        'Makes an account with an unverified address and mails the link that confirms it (`confirmEmailVerification`); until then the account counts as an anonymous visitor for conversions. The answer is the same 202 after the same wait for a new address and for one that has an account (nothing is sent to it), and starts no session: sign in afterwards. An address on a disposable domain is refused. Limits: 5 requests per client in an hour, 2 mails a minute per address and client, 3 per address in 10 minutes, 5 per address a day.',
      operationId: 'register',
      security: PUBLIC_ACCESS,
      requestBody: credentialsBody({
        name: { type: 'string', maxLength: 100 },
        locale: localeProperty,
        acceptedTermsVersion: {
          type: 'string',
          description: 'Version (effective date) of the terms of service the user accepted; must be the current one.',
        },
      }),
      responses: {
        '202': opaqueAccepted('Accepted.'),
        '400': createCodedErrorResponse(
          'Invalid JSON, email or password length, a name over 100 characters (`invalid_name`); an address on a disposable domain (`disposable_email`); terms of service not accepted (`terms_not_accepted`), accepted in an earlier version (`terms_outdated`), or a client address the forwarding headers do not name (`client_address_unknown`).',
          ['invalid_json', 'invalid_email', 'invalid_name', 'disposable_email', 'password_length', 'terms_not_accepted', 'terms_outdated', 'client_address_unknown']
        ),
        '429': {
          ...createProblemResponse('Too many registration attempts (problem type `rate-limited`, `code` "login_locked", the wait in `retryAfterSeconds`), or too many mails for the address (`code` "mail_rate_limited"); see `Retry-After`.'),
          headers: { 'Retry-After': { schema: { type: 'integer' } } },
        },
        '500': createErrorResponse('Registration failed on the server (fixed `error`, no `code`).'),
        '503': createCodedErrorResponse('The client-IP trust configuration of the server is missing or invalid, or the day\'s budget of verification mails is used up so no account is made; see `Retry-After`.', ['client_ip_unconfigured', 'mail_temporarily_unavailable']),
      },
    },
  },
  '/api/convert': {
    post: {
      ...INTERNAL,
      summary: 'Convert File (Web Application)',
      description: 'Converts one file and streams the result without retaining it. Anonymous callers use the IP quota.',
      operationId: 'convertFileInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: multipartBody(CONVERT_FORM_PROPERTIES, ['file', 'targetFormat']),
      responses: {
        '200': {
          ...binaryResponse('Converted file.'),
          headers: { ...FRAME_RESPONSE_HEADERS, ...DROPPED_STREAMS_RESPONSE_HEADERS, ...CONVERSION_WARNINGS_RESPONSE_HEADERS },
        },
        '400': createCodedErrorResponse('Invalid input, unsupported conversion, or spoofed file, or a body that is declared `multipart/form-data` but cannot be parsed ("multipart_required").', CONVERT_CODES[400]),
        '401': createProblemResponse('Authentication required.'),
        '422': {
          description: `Page count exceeds the tier limit, the document or the archive header is encrypted, password protected or DRM protected so its text cannot be read (with a \`code\` such as "password_required" or "encrypted_input"), a part of a multi-volume archive is missing ("missing_volume"), or: ${PDFA_PROBLEM_DESCRIPTION}`,
          content: {
            ...createCodedErrorResponse('', CONVERT_CODES[422]).content,
            'application/problem+json': createPdfaProblemResponse('').content['application/problem+json'],
          },
        },
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${PAYLOAD_LIMIT_DESCRIPTION} Or: ${INPUT_PIXEL_LIMIT_DESCRIPTION} A file over the plan limit names \`plan\`, \`sizeBytes\` and \`limitBytes\`; a decode limit has \`code\` "input_over_limit".`),
        '429': createTooManyRequestsResponse(''),
        '415': createCodedErrorResponse('The body is not `multipart/form-data`.', ['multipart_required']),
        '500': createErrorResponse('A fault of the server, a cause the server did not classify or a typed error whose class declares a server fault, answered with the fixed `error` "The conversion failed on the server." and no `code`.'),
        '499': createProblemResponse(CLIENT_CLOSED_DESCRIPTION),
        '503': {
          description: ENGINE_UNAVAILABLE_DESCRIPTION,
          content: {
            ...createCodedErrorResponse('', CONVERT_CODES[503]).content,
            'application/problem+json': createProblemResponse('').content['application/problem+json'],
          },
        },
        '504': createProblemResponse(JOB_TIMEOUT_DESCRIPTION),
      },
    },
  },
  '/api/convert/batch': {
    post: {
      ...INTERNAL,
      summary: 'Convert Files in Batch (Web Application)',
      description: 'Converts several files and returns them as one ZIP archive.',
      operationId: 'convertBatchInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: multipartBody({
        files: { type: 'array', maxItems: 100, items: { type: 'string', format: 'binary' }, description: `Up to ${formatBytes(SINGLE_REQUEST_FILE_MAX_BYTES)} in total, the most one request carries.` },
        targetFormats: { type: 'string', description: 'JSON map of filename to target format; `default` applies to the rest.' },
        options: { type: 'string', description: CONVERT_OPTIONS_DESCRIPTION },
        onError: { type: 'string', enum: ['fail', 'continue'], description: 'Failure policy: "fail" aborts on first failure, "continue" bundles successes and returns _failures.json.' },
      }, ['files']),
      responses: {
        '200': binaryResponse('ZIP archive of converted files.', 'application/zip'),
        '400': {
          description:
            'No files, invalid input, or nothing could be converted. A file the dispatcher rejects (spoofed signature, malformed input) returns a problem document.',
          content: {
            ...createErrorResponse('').content,
            'application/problem+json': createCodedProblemResponse('', V1_CONVERT_CODES[400]).content['application/problem+json'],
          },
        },
        '401': createProblemResponse('Authentication required.'),
        '422': createCodedPdfaProblemResponse(
          `The file is intact but the engine cannot convert it: the document is encrypted, password protected or DRM protected so its text cannot be read, an archive uses a method no engine here decodes, a CAD or font file the readers refuse, an audio file with no samples, or the conversion overran its CPU limit (these name the cause in \`code\`). An archive whose entry names collide when unpacked is also a 422 ("archive_entry_collision"). ${PDFA_PROBLEM_DESCRIPTION}`,
          V1_CONVERT_CODES[422]
        ),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${PAYLOAD_LIMIT_DESCRIPTION} Or: ${INPUT_PIXEL_LIMIT_DESCRIPTION}`),
        '429': createTooManyRequestsResponse(''),
        '500': createErrorResponse('Conversion failed.'),
        '499': createProblemResponse(CLIENT_CLOSED_DESCRIPTION),
        '503': createCodedProblemResponse(ENGINE_UNAVAILABLE_DESCRIPTION, V1_CONVERT_CODES[503]),
        '504': createProblemResponse(JOB_TIMEOUT_DESCRIPTION),
      },
    },
  },
  '/api/fetch-url': {
    post: {
      ...INTERNAL,
      summary: 'Fetch Remote File',
      description: 'Downloads a public HTTP(S) file for conversion. Every redirect hop is checked against private address ranges.',
      operationId: 'fetchRemoteFile',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['url'],
              properties: {
                url: { type: 'string', format: 'uri' },
                headers: {
                  type: 'object',
                  additionalProperties: { type: 'string' },
                  description: 'Optional request headers forwarded to remote host (up to 16, forbidden/hop-by-hop headers excluded).',
                },
              },
            },
          },
        },
      },
      responses: {
        '200': binaryResponse('Remote file content; `X-Filename` holds the URI-encoded name.'),
        '400': createCodedErrorResponse('A body that is not a JSON object, a missing or invalid URL, or the remote server returned 4xx (its status in `remoteStatus`).', URL_IMPORT_CODES[400]),
        '401': createProblemResponse('Authentication required.'),
        '403': createCodedErrorResponse('URL resolves to a private address.', ['address_blocked']),
        '413': createCodedErrorResponse('Remote file exceeds the 100 MB limit of an import from a link. A file of up to the plan limit is added from the device.', ['file_too_large']),
        '429': linkImportBudgetResponse(
          'The daily byte budget of the caller refuses the import (problem type `' + PROBLEM_TYPE_BASE + 'upload-budget-exceeded`, with `limitBytes`, and `plan` for an account). `refusal` "daily-bytes": the budget was used up before the import started, or the bytes it read took the day past the budget, which stops it; both last until midnight UTC. `refusal` "larger-than-left": the file declares a length larger than the `leftBytes` the day has left, and is refused before it is read. The bytes an import reads count toward the budget however it ends. A file past the import limit is the 413. Or the caller has no conversion left today (problem type `' + PROBLEM_TYPE_BASE + 'quota-exceeded`).' +
            CONCURRENCY_LIMIT_NOTE
        ),
        '499': createProblemResponse('The client closed the connection before the import finished (problem type `' + PROBLEM_TYPE_BASE + 'client-closed-request`). The bytes received until the import stopped count toward the daily byte budget.'),
        '502': createCodedErrorResponse('Redirect failure, remote 5xx (its status in `remoteStatus`), or empty body.', URL_IMPORT_CODES[502]),
        '500': createCodedErrorResponse('The file could not be fetched for a reason the server did not classify (fixed `error`).', ['fetch_failed']),
        '503': createProblemResponse('An anonymous caller while the server cannot tell visitors apart (problem type `' + PROBLEM_TYPE_BASE + 'client-ip-trust-unconfigured`).'),
        '504': createCodedErrorResponse('The remote did not send the whole file within the synchronous deadline.', ['fetch_timeout']),
      },
    },
  },
  '/api/health': {
    get: {
      ...INTERNAL,
      summary: 'Health Check',
      description:
        'Readiness probe built from live checks: Redis PING (only when Redis is configured) and storage reachability decide the status; a failure of either makes the service unhealthy (503). ' +
        'The native tools soffice, ffmpeg, ffprobe, pdftoppm, pdftotext, tesseract, 7z and dcraw_emu are probed as advisory components: a missing tool fails only the conversions that need it. Results are cached for a few seconds. ' +
        'Anonymous callers receive only `status`. A loopback request in production (or a non-production request) with an API key holding the admin wildcard (*) scope also receives the per-component view; the view names components and coarse reasons, never paths, hosts or credentials. Requests carrying external proxy forwarding headers in production are refused the detailed view (403).',
      operationId: 'getHealth',
      security: ANONYMOUS_OR_SCOPE('*'),
      responses: {
        '200': healthResponse('Redis (when configured) and storage are available.'),
        '401': createProblemResponse('The API key is invalid.'),
        '403': createProblemResponse('The API key lacks the admin wildcard (*) scope or the detailed view was requested through external proxy forwarding headers in production.'),
        '503': healthResponse('Redis or storage is unavailable.'),
      },
    },
  },
  '/api/health/live': {
    get: {
      ...INTERNAL,
      summary: 'Liveness Check',
      description:
        'Answers 200 as long as the web process serves requests. It asks no Redis, storage or worker, so a dependency outage never changes it; `GET /api/health` is the readiness probe for those. ' +
        'The container health check asks it. The host proxy does not forward it; only the loopback port of the web service answers it.',
      operationId: 'getLiveness',
      security: PUBLIC_ACCESS,
      responses: {
        '200': createJsonResponse('The process is serving requests.', { status: { type: 'string', enum: ['alive'] } }),
      },
    },
  },
  '/api/health/conversion': {
    get: {
      ...INTERNAL,
      summary: 'Deploy Smoke Conversion',
      description:
        'The check the deploy runs after a release starts: a one-pixel PPM of the route\'s own, converted to PNG through the conversion dispatcher, so the native engines run in their sandbox. ' +
        'It reads nothing of the request and charges no daily allowance. Callers at once share one conversion, and its outcome is reused for 5 seconds. ' +
        'The host proxy does not forward it and production requests carrying external forwarding headers are refused (404); only the loopback port of the web service answers it.',
      operationId: 'getSmokeConversion',
      security: PUBLIC_ACCESS,
      responses: {
        '200': binaryResponse('The one-pixel PNG.', 'image/png'),
        '404': createErrorResponse('Refused when accessed via external proxy forwarding headers in production.'),
        '499': createProblemResponse('The client closed the connection first (problem type `' + PROBLEM_TYPE_BASE + 'client-closed-request`). The shared conversion goes on for the other callers. No client is left to read this answer.'),
        '500': createErrorResponse('The conversion failed on the server (fixed `error`, no `code`).'),
        '504': createProblemResponse('The conversion did not finish within 30 seconds. It is stopped, and callers get this answer until it has ended.'),
      },
    },
  },
  '/api/client-errors': {
    post: {
      ...INTERNAL,
      summary: 'Report a Browser Crash',
      description:
        'Takes the report of an error that a page of this site threw, rejected or caught in an error boundary, and writes one server log line of the fields it keeps (the error name, the message and at most 8 stack frames of the build\'s scripts with file names, addresses, links and tokens cut out, the page path without its query string, the release and the browser family). The line holds no client address and no cookie. ' +
        'Only a request from a page of this site is taken (`Sec-Fetch-Site: same-origin`, or an `Origin` of the host). The body is at most ' + CLIENT_ERROR_MAX_BODY_BYTES + ' bytes, and a client may send 10 reports a minute.',
      operationId: 'reportClientError',
      security: PUBLIC_ACCESS,
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['kind', 'message', 'path'],
              properties: {
                kind: { type: 'string', enum: [...CLIENT_ERROR_KINDS] },
                name: { type: 'string', maxLength: MAX_NAME_CHARS },
                message: { type: 'string', maxLength: MAX_MESSAGE_CHARS },
                stack: { type: 'string', maxLength: MAX_STACK_CHARS },
                digest: { type: 'string', maxLength: 32 },
                path: { type: 'string', maxLength: MAX_PATH_CHARS, description: 'The path of the page, which the server cuts at a query string or fragment.' },
                release: { type: 'string', description: 'The commit the build was made from.' },
              },
            },
          },
        },
      },
      responses: {
        '204': { description: 'The report was taken. The answer has no body.' },
        '400': createProblemResponse('The body is not a crash report, or its Content-Length is not a whole number of bytes.'),
        '403': createProblemResponse('The request is not from a page of this site.'),
        '413': createProblemResponse('The body is over the limit.'),
        '429': {
          ...createProblemResponse('Too many reports from this client; see `Retry-After`.'),
          headers: { 'Retry-After': { schema: { type: 'integer' } } },
        },
        '503': createProblemResponse('The client-IP trust configuration of the server is missing or invalid, or the store that counts the reports is unavailable; see `Retry-After`.'),
      },
    },
  },
  '/api/queue/jobs': {
    post: {
      ...INTERNAL,
      summary: 'Enqueue Conversion Job (Web Application)',
      operationId: 'enqueueJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              required: ['targetFormat'],
              properties: {
                file: { type: 'string', format: 'binary' },
                targetFormat: { type: 'string' },
                options: { type: 'string' },
                storageKey: { type: 'string' },
              },
            },
          },
          'application/json': {
            schema: {
              type: 'object',
              required: ['targetFormat'],
              properties: {
                filename: { type: 'string' },
                targetFormat: { type: 'string' },
                options: { type: 'object' },
                storageKey: { type: 'string' },
                inputBufferBase64: { type: 'string' },
                fileSize: { type: 'integer' },
              },
            },
          },
        },
      },
      responses: {
        '200': createJsonResponse('Job enqueued.', {
          success: { type: 'boolean' },
          jobId: { type: 'string' },
          status: { type: 'string' },
          progress: { type: 'number' },
          createdAt: { type: 'number' },
          queue: { type: 'string' },
        }),
        '400': createErrorResponse('Missing target format or invalid input.'),
        '401': createErrorResponse('Authentication required.'),
        '404': createErrorResponse('Storage object not found or not usable by the caller.'),
        '409': createProblemResponse('A request with the same `Idempotency-Key` is still running; send it again after `Retry-After`.'),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${PLAN_FILE_LIMIT_DESCRIPTION} Or: a file in the request (multipart \`file\` or \`inputBufferBase64\`) is over ${formatBytes(INLINE_JOB_PAYLOAD_MAX_BYTES)}; a larger file is uploaded through \`/api/storage/multipart\` and named by \`storageKey\`.`),
        '500': createErrorResponse('Enqueue failed.'),
      },
    },
    get: {
      ...INTERNAL,
      summary: 'List Queue Jobs (Web Application)',
      operationId: 'listJobsInternal',
      security: requireScope('convert:read'),
      parameters: [
        {
          name: 'status',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['waiting', 'active', 'completed', 'failed', 'delayed', 'cancelled'] },
        },
      ],
      responses: {
        '200': createJsonResponse('Up to 50 jobs and job graphs of the caller, newest first. A graph is listed once under its own id, named `graph`, and a running graph is `active`; its node jobs are not listed.', {
          success: { type: 'boolean' },
          total: { type: 'integer' },
          jobs: { type: 'array', items: { type: 'object' } },
        }),
        '400': createErrorResponse('Invalid status filter.'),
        '401': createErrorResponse('Authentication required.'),
      },
    },
  },
  '/api/queue/jobs/{id}': {
    get: {
      ...INTERNAL,
      summary: 'Get Queue Job (Web Application)',
      description: 'Returns job state, or a Server-Sent Events stream with `?stream=true` or `Accept: text/event-stream`.',
      operationId: 'getJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:read'),
      parameters: [
        createPathParameter('id', 'Job identifier.'),
        { name: 'stream', in: 'query', required: false, schema: { type: 'string', enum: ['true'] } },
      ],
      responses: {
        '200': {
          description: 'Job state, or an event stream that closes on a terminal state. A failed job names its cause in `failedRefusalCode` (one of the `code` values of `POST /api/convert`) next to `failedCode`, `failedStatus` and `failedReason`.',
          content: {
            'application/json': { schema: { type: 'object' } },
            'text/event-stream': { schema: { type: 'string' } },
          },
        },
        '404': createErrorResponse('Job not found or owned by another user.'),
      },
    },
    delete: {
      ...INTERNAL,
      summary: 'Cancel Queue Job (Web Application)',
      operationId: 'cancelJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      parameters: [createPathParameter('id', 'Job identifier.')],
      responses: {
        '200': createJsonResponse('Job cancelled.', { success: { type: 'boolean' }, message: { type: 'string' } }),
        '404': createErrorResponse('Job not found or owned by another user.'),
        '409': createErrorResponse('Job can no longer be cancelled, or it is one node of a graph job (`graphId` names the graph, which is cancelled as a whole).'),
      },
    },
  },
  '/api/queue/stats': {
    get: {
      ...INTERNAL,
      summary: 'Get Queue Statistics',
      description: 'For the operator on the host: the proxy of the deployment does not forward this path, so only the loopback port of the web service answers it.',
      operationId: 'getQueueStats',
      security: PUBLIC_ACCESS,
      responses: {
        '200': createJsonResponse('Queue counts and process statistics.', {
          success: { type: 'boolean' },
          queue: { type: 'string' },
          counts: { type: 'object' },
          storage: { type: 'object' },
          system: { type: 'object' },
        }),
      },
    },
  },
  '/api/storage/bundle': {
    get: {
      ...INTERNAL,
      summary: 'Stream Prepared Storage Bundle Ticket as ZIP Archive',
      description: 'Consumes a single-use bundle ticket issued by POST /api/storage/bundle?prepare=1 and streams the ZIP archive directly.',
      operationId: 'downloadPreparedStorageBundle',
      security: [...requireScope('storage:download'), {}],
      parameters: [
        {
          name: 'ticket',
          in: 'query',
          required: true,
          schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          description: 'Single-use bundle ticket returned by POST /api/storage/bundle?prepare=1.',
        },
      ],
      responses: {
        '200': {
          description: 'Streaming ZIP archive containing requested files.',
          content: {
            'application/zip': { schema: { type: 'string', format: 'binary' } },
          },
        },
        '400': createErrorResponse('Malformed forwarding headers for anonymous ticket verification.'),
        '401': createErrorResponse('Invalid, expired, or missing explicit credentials.'),
        '403': createErrorResponse('API key lacks the "storage:download" scope or account is suspended.'),
        '404': createErrorResponse('Ticket invalid, expired, owned by another caller, or referenced files missing.'),
        '410': createErrorResponse('One or more retained files have already expired and been deleted.'),
        '413': createErrorResponse('Total bundle size exceeds 2 GiB.'),
        '429': createErrorResponse('Sync concurrency slot limit exceeded.'),
        '503': createErrorResponse('Authentication store or sync concurrency backend temporarily unavailable.'),
      },
    },
    post: {
      ...INTERNAL,
      summary: 'Stream Storage Files as ZIP Archive',
      description: 'Bundles multiple stored files into a streaming ZIP archive on caller request without buffering in memory, or issues a single-use download ticket when prepare=1.',
      operationId: 'bundleStorageFiles',
      security: [...requireScope('storage:download'), {}],
      parameters: [
        {
          name: 'prepare',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['1'] },
          description: 'When set to "1", verifies files and returns a single-use ticket URL instead of streaming the ZIP immediately.',
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['files'],
              properties: {
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['key', 'name'],
                    properties: {
                      key: { type: 'string', description: 'Storage key of the file.' },
                      name: { type: 'string', description: 'Target filename inside the ZIP.' },
                    },
                  },
                },
                archiveName: { type: 'string', description: 'Name of the generated ZIP file.' },
              },
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'Streaming ZIP archive containing requested files, or JSON ticket payload when prepare=1.',
          content: {
            'application/zip': { schema: { type: 'string', format: 'binary' } },
            'application/json': {
              schema: {
                type: 'object',
                required: ['success', 'downloadUrl'],
                properties: {
                  success: { type: 'boolean' },
                  downloadUrl: { type: 'string' },
                },
              },
            },
          },
        },
        '400': createErrorResponse('Invalid request body or files array.'),
        '401': createErrorResponse('Invalid, expired, or missing explicit credentials.'),
        '403': createErrorResponse('API key lacks the "storage:download" scope or account is suspended.'),
        '404': createErrorResponse('One or more files not found or owned by another user.'),
        '410': createErrorResponse('One or more retained files have already expired and been deleted.'),
        '413': createErrorResponse('JSON request body exceeds 1 MiB or total bundle size exceeds 2 GiB.'),
        '429': createErrorResponse('Rate limit or sync concurrency slot limit exceeded.'),
      },
    },
  },
  '/api/storage/file/{key}': {
    delete: {
      ...INTERNAL,
      summary: 'Delete Retained Storage File',
      description: 'Deletes a retained conversion output or capability file immediately on caller request.',
      operationId: 'deleteRetainedStorageFile',
      security: [...requireScope('storage:download'), {}],
      parameters: [createPathParameter('key', 'URL-encoded storage key, as returned in downloadUrl.')],
      responses: {
        '200': createJsonResponse('File deleted.', { success: { type: 'boolean' }, message: { type: 'string' } }),
        '401': createErrorResponse('Authentication required.'),
        '403': createErrorResponse('Forbidden.'),
        '404': createErrorResponse('File not found or owned by another user.'),
        '500': createErrorResponse('Storage error.'),
      },
    },
  },
  '/api/storage/multipart': {
    post: {
      ...INTERNAL,
      summary: 'Legacy Multipart Upload',
      description:
        'Web application upload flow selected by `action`: `initiate` (JSON `filename`, `totalSize`, optional `mimeType` and `partSize` from 5 MiB to 64 MiB, and an optional `Idempotency-Key` header that makes it safe to send again), `chunk` (raw body of at most 64 MiB with `x-upload-id` and `x-part-number`, and a `Content-Length`; parts sent at once are held together to `totalSize`), `complete` (parts numbered 1, 2, 3 and so on, holding exactly `totalSize`, and an optional `Idempotency-Key`), `abort`, `discard` (JSON `key`: deletes a completed upload no job reads), or `presign` (no part link for an upload without an account). The browser sends a file over 64 MiB this way, then starts a job with `POST /api/queue/jobs` on the stored `key`; an upload no job reads is deleted after an hour. An anonymous visitor may use it: its session and its stored key are reached by their random id and key, and it may have 2 uploads open and declare 2 GiB a day. An `Idempotency-Key` is scoped to the account, or to the address bucket of an anonymous visitor. Public clients use `/api/v1/uploads`.',
      operationId: 'legacyMultipartUpload',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      parameters: [
        {
          name: 'action',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['initiate', 'chunk', 'complete', 'abort', 'discard', 'presign'], default: 'initiate' },
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': { schema: { type: 'object' } },
          'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
        },
      },
      responses: {
        '200': createJsonResponse('Action result.', { success: { type: 'boolean' } }),
        '400': createProblemResponse('Unknown action or invalid input.'),
        '401': createProblemResponse('Authentication required.'),
        '403': createProblemResponse('`presign` of a part of an upload without an account.'),
        '404': createProblemResponse('Upload not found, or not usable by the caller.'),
        '409': createProblemResponse('`discard` of an upload a job reads, or a repeat of an `Idempotency-Key` that is still running.'),
        '411': createProblemResponse(LENGTH_REQUIRED_DESCRIPTION),
        '413': createProblemResponse(`${PLAN_FILE_LIMIT_DESCRIPTION} Or: a part is over 64 MiB, or would bring the upload past its \`totalSize\` with the parts stored and on the way.`),
        '429': createProblemResponse('No conversion could start for the caller now (the daily quota or the conversions in progress), or an anonymous visitor has 2 uploads open or has declared 2 GiB today, or an account holds the most uploads its plan allows open (5 free, 25 paid) or has them declare more than 2 GiB (free) or 20 GiB (paid) between them.'),
        '503': createProblemResponse('A part, a completion or an abort could not reach the store or the budget; send it again after `Retry-After`. Or: uploads without an account are off because no proxy is declared (`TRUSTED_PROXIES`).'),
      },
    },
  },
  '/api/ocr-assets/{version}/{asset}': {
    get: {
      ...INTERNAL,
      summary: 'Get Browser OCR Asset',
      description:
        'Serves a pinned Tesseract.js worker or WASM core script verified against the committed SHA-256 manifest, or an installed `.traineddata` language file verified against Tesseract header and size bounds.',
      operationId: 'getOcrAsset',
      security: PUBLIC_ACCESS,
      parameters: [
        createPathParameter('version', 'Pinned OCR asset bundle version.'),
        createPathParameter('asset', 'OCR engine or language asset path inside the versioned bundle.'),
      ],
      responses: {
        '200': {
          description: 'Verified OCR asset bytes.',
          content: {
            'application/javascript': { schema: { type: 'string', format: 'binary' } },
            'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
          },
        },
        '304': { description: 'Asset matches the caller\'s `If-None-Match` tag.' },
        '404': createProblemResponse('Unknown version, asset path, or uninstalled OCR language data (problem type `' + PROBLEM_TYPE_BASE + 'not-found`).'),
        '500': createProblemResponse('The pinned asset is missing on disk or failed manifest or header integrity verification (problem type `' + PROBLEM_TYPE_BASE + 'ocr-asset-integrity-failed`).'),
      },
    },
  },
  '/api/og': {
    get: {
      ...INTERNAL,
      summary: 'Get Localized Social Preview Card',
      description:
        'Renders a 1200x630 PNG OpenGraph and Twitter preview card for a canonical public page path in a supported locale (`en` or `ko`).',
      operationId: 'getSocialPreviewCard',
      security: PUBLIC_ACCESS,
      parameters: [
        {
          name: 'locale',
          in: 'query',
          required: false,
          description: 'Card locale (`en`, `ko`, `es`, `de`, or `fr`; defaults to `en`).',
          schema: { type: 'string', enum: ['en', 'ko', 'es', 'de', 'fr'], default: 'en' },
        },
        {
          name: 'path',
          in: 'query',
          required: false,
          description: 'Canonical root-relative public page path (for example `/`, `/jpg-to-webp`, `/merge-pdf`, `/pricing`).',
          schema: { type: 'string', default: '/', maxLength: 256 },
        },
      ],
      responses: {
        '200': {
          description: 'Rendered 1200x630 PNG social preview card.',
          content: {
            'image/png': { schema: { type: 'string', format: 'binary' } },
          },
        },
        '400': createProblemResponse('Unsupported locale or malformed `path` query parameter.'),
        '404': createProblemResponse('No public page exists at the requested `path`.'),
        '429': createProblemResponse('Edge burst rate limit exceeded; retry after `Retry-After` seconds.'),
      },
    },
  },
  '/api/openapi.json': {
    get: {
      ...INTERNAL,
      summary: 'Get OpenAPI Document',
      operationId: 'getOpenApiDocument',
      security: PUBLIC_ACCESS,
      responses: openApiDocumentResponse,
    },
  },
  '/api/v1/openapi': {
    get: {
      ...INTERNAL,
      summary: 'Get OpenAPI Document (Alias)',
      operationId: 'getOpenApiDocumentV1',
      security: PUBLIC_ACCESS,
      responses: openApiDocumentResponse,
    },
  },
  '/api/v1/openapi.json': {
    get: {
      ...INTERNAL,
      summary: 'Get OpenAPI Document (JSON Alias)',
      operationId: 'getOpenApiDocumentJsonV1',
      security: PUBLIC_ACCESS,
      responses: openApiDocumentResponse,
    },
  },
  '/api/capture/jobs': {
    post: {
      ...INTERNAL,
      summary: 'Enqueue Website Capture Job (Web Application)',
      description: 'Validates a public web page URL and capture options, seals the URL, and dispatches a `capture.website` job onto the `memory` queue.',
      operationId: 'createCaptureJobInternal',
      security: ANONYMOUS_OR_SCOPE('convert:write'),
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['url', 'targetFormat'],
              properties: {
                url: { type: 'string', maxLength: 8192, description: 'Public http or https URL on port 80 or 443.' },
                targetFormat: { type: 'string', enum: ['pdf', 'png', 'jpg'] },
                options: { type: 'object', additionalProperties: true, description: 'Optional website capture options (`CaptureOptions`).' },
              },
            },
          },
        },
      },
      responses: {
        '201': createJsonResponse('Website capture job enqueued.', {
          success: { type: 'boolean' },
          jobId: { type: 'string' },
          status: { type: 'string' },
          progress: { type: 'number' },
          createdAt: { type: 'number' },
          queue: { type: 'string' },
        }),
        '400': createProblemResponse('Missing targetFormat or malformed JSON request body.'),
        '401': createProblemResponse('Authentication required or invalid credentials.'),
        '409': createProblemResponse('A request with the same `Idempotency-Key` is still running; retry after `Retry-After`.'),
        '413': createProblemResponse('Request body exceeds limit.'),
        '415': createProblemResponse('Unsupported Content-Type; expected application/json.'),
        '422': createProblemResponse('Website capture disabled (`capture_unavailable`), URL rejected (`capture_target_blocked`), or invalid capture options.'),
        '429': createTooManyRequestsResponse('Concurrency limit or daily quota exceeded.'),
        '500': createProblemResponse('Internal server fault.'),
        '503': createProblemResponse('Queue or live worker pool unavailable.'),
      },
    },
  },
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
            },
            ['files', 'tool']
          ).content,
        },
      },
      responses: {
        '201': createJsonResponse('Tool job queued.', {
          success: { type: 'boolean' },
          id: { type: 'string' },
          status: { type: 'string' },
        }),
        '400': createErrorResponse('Invalid request.'),
        '401': createErrorResponse('Unauthorized.'),
        '413': createProblemResponse('Payload too large.'),
        '415': createErrorResponse('Unsupported media type.'),
        '429': createTooManyRequestsResponse(''),
        '500': createErrorResponse('Server error.'),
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
          status: { type: 'string' },
          progress: { type: 'number' },
          result: { type: 'object' },
        }),
        '401': createErrorResponse('Unauthorized.'),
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
  ...toolPaths,
};
