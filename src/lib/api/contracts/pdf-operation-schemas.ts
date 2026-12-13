import { pageSpecSchema } from './page-spec-schema';
import { SERVER_ONLY_KEYWORD } from './server-only-options';

/** Options of the PDF page operations of a job graph: split, rotate, reorder and optimize. */

const MAX_SPLIT_RANGES_PARTS = 1000;

export const PdfSplitOptionsSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    'pdf.split-pages node: cuts the PDF into parts and returns one ZIP of PDFs. Give `ranges` or `everyNPages`; with neither, every page becomes a file of its own.',
  properties: {
    ranges: pageSpecSchema(`One part per comma separated range, in the order written (for example "1-3,4-6,7-"). At most ${MAX_SPLIT_RANGES_PARTS} parts.`),
    everyNPages: {
      type: 'integer',
      minimum: 1,
      description: 'One part per this many pages; the last part holds the remainder.',
    },
  },
} as const;

const PdfRotationDegreesSchema = {
  type: 'integer',
  enum: [90, 180, 270],
  description: 'Degrees clockwise, added to the rotation the page already has.',
} as const;

export const PdfRotateOptionsSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    'pdf.rotate-pages node. Give `rotation` (for `pages`, every page when omitted), or `rotations` to turn several groups of pages by different amounts; not both.',
  properties: {
    rotation: PdfRotationDegreesSchema,
    pages: pageSpecSchema('Pages to turn (for example "1-3,5" or "2-"). Every page when omitted.'),
    rotations: {
      type: 'array',
      minItems: 1,
      description: 'One entry per group of pages; a page in two groups turns by both.',
      items: {
        type: 'object',
        required: ['rotation'],
        additionalProperties: false,
        properties: {
          rotation: PdfRotationDegreesSchema,
          pages: pageSpecSchema('Pages of this group. Every page when omitted.'),
        },
      },
    },
  },
} as const;

export const PdfReorderOptionsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['order'],
  description: 'pdf.reorder-pages node.',
  properties: {
    order: pageSpecSchema('The pages to put first, in the new order (for example "3,1,2" or "4-6,1-3"); a full order lists every page once. Pages not listed follow in their original order, so no page is lost. A page listed twice answers 400.'),
  },
} as const;

export const PdfOptimizeOptionsSchema = {
  type: 'object',
  additionalProperties: false,
  description:
    'optimize node on a PDF, PNG, or JPEG. The result is never larger than the input (unless PDF signature flattening is requested): when the profile gains nothing the input is returned and the node reports `optimized: false`.',
  properties: {
    profile: {
      type: 'string',
      enum: ['web', 'print', 'archive', 'max'],
      default: 'web',
      description:
        '`web`: balanced compression (150 dpi PDF, quality 80 JPEG, palette PNG). `print`: high quality (300 dpi PDF, quality 88 JPEG, lossless PNG). `archive`: lossless/archival (qpdf repacking for PDF, lossless PNG, quality 92 mozjpeg). `max`: aggressive compression (72 dpi PDF, quality 65 JPEG, quantized PNG).',
    },
    flatten_signatures: {
      type: 'boolean',
      default: false,
      description:
        'PDF only. Flatten interactive digital signature fields (/FT /Sig) into static page content before compressing so signature widgets are baked in and no longer interactive.',
    },
  },
} as const;

export const PdfWatermarkOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/pdf-watermark-options.json',
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', enum: ['text', 'image'] },
    text: { type: 'string', description: 'Watermark text.' },
    fontSize: { type: 'number', minimum: 6, maximum: 200, description: 'Font size in points.' },
    fontColor: {
      type: 'string',
      pattern: '^(#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})|rgb\\(\\s*[0-9]{1,3}\\s*,\\s*[0-9]{1,3}\\s*,\\s*[0-9]{1,3}\\s*\\))$',
      description: 'Text colour as `#rgb`, `#rrggbb` or `rgb(r,g,b)`. Any other value is a 400.',
    },
    fontFamily: { type: 'string', description: 'Font family name.' },
    image: { type: 'string', description: 'Base64 image data or URI.' },
    imageType: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format type.' },
    opacity: { type: 'number', minimum: 0, maximum: 1, description: 'Watermark opacity (0.0 - 1.0).' },
    rotation: { type: 'number', description: 'Rotation in degrees.' },
    position: {
      type: 'string',
      enum: [
        'tile',
        'top-left',
        'top-center',
        'top-right',
        'center-left',
        'center',
        'center-right',
        'bottom-left',
        'bottom-center',
        'bottom-right',
      ],
      description: 'Position on page or tile across entire page.',
    },
    pages: { type: 'string', description: 'Page ranges to watermark (e.g. 1-3,5).' },
    layer: { type: 'string', enum: ['over', 'under'], description: 'Draw on top of or beneath page content.' },
    scale: { type: 'number', minimum: 0.01, maximum: 10, description: 'Scaling factor.' },
  },
} as const;

/**
 * Longest password the API accepts, in characters. A password is sealed for the queue, and a blob holds 64 KiB: the
 * longest list of passwords (MAX_PASSWORD_LIST_ITEMS of them, each written with six-byte escapes) stays below that.
 */
export const MAX_PASSWORD_LENGTH = 256;
export const MAX_PASSWORD_LIST_ITEMS = 32;

export const PdfProtectOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/pdf-protect-options.json',
  type: 'object',
  additionalProperties: false,
  properties: {
    userPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH, description: 'Password required to open the PDF.' },
    ownerPassword: { type: 'string', maxLength: MAX_PASSWORD_LENGTH, description: 'Master password required to modify permissions.' },
    keyLength: { type: 'integer', enum: [128, 256], description: 'Encryption key bit length (default 256).' },
    permissions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        print: { type: 'string', enum: ['none', 'low', 'full'], description: 'Allowed printing quality.' },
        modify: { type: 'string', enum: ['none', 'assembly', 'annotate', 'form', 'all'], description: 'Allowed modifications.' },
        extract: { type: 'boolean', description: 'Allow text and graphic extraction.' },
        annotate: { type: 'boolean', description: 'Allow comments and form filling.' },
      },
    },
  },
} as const;

export const PdfAOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/pdfa-options.json',
  type: 'object',
  additionalProperties: false,
  properties: {
    conformance: { type: 'string', enum: ['pdfa-1b', 'pdfa-2b', 'pdfa-3b'], description: 'PDF/A conformance level. Defaults to pdfa-2b.' },
    recalculate: { type: 'boolean', description: 'Trigger recalculation during conversion.' },
  },
} as const;

export const MAX_SIGN_P12_BASE64_LENGTH = 360_000;
export const MAX_SIGN_CERT_PEM_LENGTH = 131_072;
export const MAX_SIGN_PRIVATE_KEY_PEM_LENGTH = 65_536;
export const MAX_SIGN_TEXT_LENGTH = 256;
export const MAX_REDACT_OVERLAY_TEXT_LENGTH = 64;
export const MAX_REDACT_PATTERNS = 100;
export const MAX_REDACT_REGIONS = 500;

export const PdfSignOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/pdf-sign-options.json',
  type: 'object',
  additionalProperties: false,
  [SERVER_ONLY_KEYWORD]: ['sealedSignCredentials'],
  description:
    'Cryptographic PKCS#7 / PAdES-BES detached digital signature options for `pdf.sign` nodes. Provide either `p12Base64` or both `certificatePem` and `privateKeyPem`.',
  properties: {
    p12Base64: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SIGN_P12_BASE64_LENGTH,
      description: 'Base64-encoded PKCS#12 (.p12/.pfx) archive (max 256 KiB decoded), mutually exclusive with PEM credentials.',
    },
    certificatePem: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SIGN_CERT_PEM_LENGTH,
      description: 'PEM-encoded leaf certificate or certificate chain (max 128 KiB, 16 certs), paired with `privateKeyPem`.',
    },
    privateKeyPem: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SIGN_PRIVATE_KEY_PEM_LENGTH,
      description: 'PEM-encoded private key (max 64 KiB), paired with `certificatePem`.',
    },
    passphrase: {
      type: 'string',
      maxLength: MAX_PASSWORD_LENGTH,
      description: 'Optional passphrase for the PKCS#12 archive or encrypted PEM private key.',
    },
    subFilter: {
      type: 'string',
      enum: ['adbe.pkcs7.detached', 'ETSI.CAdES.detached'],
      description: 'Signature sub-filter profile (default `adbe.pkcs7.detached`).',
    },
    digestAlgorithm: {
      type: 'string',
      enum: ['sha256', 'sha384', 'sha512'],
      description: 'CMS hash digest algorithm (default `sha256`).',
    },
    reason: { type: 'string', maxLength: MAX_SIGN_TEXT_LENGTH, description: 'Signing reason metadata string.' },
    location: { type: 'string', maxLength: MAX_SIGN_TEXT_LENGTH, description: 'Signing location metadata string.' },
    contactInfo: { type: 'string', maxLength: MAX_SIGN_TEXT_LENGTH, description: 'Signer contact info metadata string.' },
    name: { type: 'string', maxLength: MAX_SIGN_TEXT_LENGTH, description: 'Signer display name metadata string.' },
    visible: {
      type: 'object',
      additionalProperties: false,
      description: 'Optional visible signature widget placement and stamp text; omit for an invisible signature.',
      properties: {
        page: { type: 'integer', minimum: 1, maximum: 100_000, description: '1-based target page number (default 1).' },
        x: { type: 'number', minimum: 0, maximum: 100_000, description: 'Left coordinate in PDF user-space points.' },
        y: { type: 'number', minimum: 0, maximum: 100_000, description: 'Bottom coordinate in PDF user-space points.' },
        width: { type: 'number', exclusiveMinimum: 0, maximum: 100_000, description: 'Widget width in points (> 0).' },
        height: { type: 'number', exclusiveMinimum: 0, maximum: 100_000, description: 'Widget height in points (> 0).' },
        text: { type: 'string', maxLength: MAX_SIGN_TEXT_LENGTH, description: 'Visible signature stamp label text.' },
        fontSize: { type: 'number', minimum: 4, maximum: 72, description: 'Stamp font size in points (4-72).' },
        borderColor: { type: 'string', maxLength: 32, description: 'Stamp border color (#rgb, #rrggbb, or rgb(r,g,b)).' },
        backgroundColor: { type: 'string', maxLength: 32, description: 'Stamp fill color (#rgb, #rrggbb, or rgb(r,g,b)).' },
      },
    },
  },
} as const;

export const PdfRedactOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/pdf-redact-options.json',
  type: 'object',
  additionalProperties: false,
  description:
    'Permanent PDF content-redaction options for `pdf.redact` nodes. Provide at least one of `regions`, `patterns`, or `preset`.',
  properties: {
    regions: {
      type: 'array',
      maxItems: MAX_REDACT_REGIONS,
      description: 'Explicit rectangular PDF user-space regions to permanently redact.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['page', 'x', 'y', 'width', 'height'],
        properties: {
          page: { type: 'integer', minimum: 1, maximum: 100_000, description: '1-based page number.' },
          x: { type: 'number', minimum: 0, maximum: 100_000, description: 'Left coordinate in PDF points.' },
          y: { type: 'number', minimum: 0, maximum: 100_000, description: 'Bottom coordinate in PDF points.' },
          width: { type: 'number', exclusiveMinimum: 0, maximum: 100_000, description: 'Region width in PDF points (> 0).' },
          height: { type: 'number', exclusiveMinimum: 0, maximum: 100_000, description: 'Region height in PDF points (> 0).' },
        },
      },
    },
    patterns: {
      type: 'array',
      maxItems: MAX_REDACT_PATTERNS,
      items: { type: 'string', minLength: 1, maxLength: MAX_SIGN_TEXT_LENGTH },
      description: 'Literal text strings to locate and permanently remove.',
    },
    caseSensitive: { type: 'boolean', description: 'Case-sensitive literal `patterns` matching (default false).' },
    preset: {
      type: 'string',
      enum: ['pii', 'strict'],
      description: 'Built-in bounded sensitive data detectors (`pii` or `strict`).',
    },
    pages: pageSpecSchema('Optional 1-based page range filter applied to `patterns` and `preset` (for example "1-3,5").'),
    color: { type: 'string', maxLength: 32, description: 'Opaque redaction fill color (#rgb, #rrggbb, or rgb(r,g,b); default #000000).' },
    overlayText: { type: 'string', maxLength: MAX_REDACT_OVERLAY_TEXT_LENGTH, description: 'Optional single-line overlay text painted inside redacted boxes.' },
    mode: {
      type: 'string',
      enum: ['auto', 'stream', 'rasterize'],
      description: 'Redaction execution mode (`auto` default, lossless `stream` excision, or `rasterize`).',
    },
    stripMetadata: { type: 'boolean', description: 'Strip document metadata, outlines, XMP, and structure tree (default true).' },
    dpi: { type: 'integer', minimum: 150, maximum: 300, description: 'Rasterization DPI when rasterizing pages (150-300, default 200).' },
  },
} as const;
