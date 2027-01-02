import { GRAPH_OPERATIONS } from '@/lib/jobs/graph-operations';
import { MAX_OUTPUT_DIMENSION } from '@/lib/conversions/image-limits';
import { ARCHIVE_COMPRESSION_LEVEL_MAX, ARCHIVE_COMPRESSION_LEVEL_MIN } from '@/lib/conversions/archive-compression-level';
import { MAX_CUSTOM_FONT_FACES, MAX_CUSTOM_FONT_FILENAME_LENGTH, MAX_CUSTOM_FONT_KEY_LENGTH } from '@/lib/conversions/custom-fonts';
import { ALLOWED_LIBREOFFICE_FILTERS } from '@/lib/conversions/pdf-export-options';

import { PIPELINE_OPERATIONS } from './enums';
import { OcrOptionProperties } from './ocr-option-schemas';
import {
  ConversionWarningsProperties,
  DroppedStreamsProperties,
  EngineTraceProperties,
  ResultRetentionSchema,
} from './result-properties';
import { MANIFEST_EXTENSION_BY_FORMAT_SCHEMA, MASTER_PLAYLIST_NAME_SCHEMA, PACKAGING_FORMATS } from '@/lib/conversions/media-packaging';
import { SERVER_ONLY_KEYWORD, SERVER_ONLY_OPTION_KEYS } from './server-only-options';
import { MAX_PASSWORD_LENGTH, MAX_PASSWORD_LIST_ITEMS, PdfAOptionsSchema, PdfOptimizeOptionsSchema, PdfProtectOptionsSchema, PdfRedactOptionsSchema, PdfReorderOptionsSchema, PdfRotateOptionsSchema, PdfSignOptionsSchema, PdfSplitOptionsSchema, PdfWatermarkOptionsSchema } from './pdf-operation-schemas';
import { pageSpecSchema } from './page-spec-schema';
import { CaptureOptionsSchema, MetadataWriteOptionsSchema } from './task-option-schemas';
import { VECTORIZE_OPTIONS_SCHEMA } from '@/lib/conversions/raster-vectorize-options';
import { AUTOCAD_VERSIONS } from '@/lib/conversions/cad-release-options';

export { MAX_PASSWORD_LENGTH, MAX_PASSWORD_LIST_ITEMS, PdfAOptionsSchema, PdfProtectOptionsSchema, PdfRedactOptionsSchema, PdfSignOptionsSchema, PdfWatermarkOptionsSchema };

export { NamedTaskSchema, NamedTaskMapSchema, TaskReportSchema, GraphNodeReportSchema } from './named-task-schemas';
export {
  JobCreateRequestSchema,
  PresetCreateRequestSchema,
  PresetSchema,
  PresetUpdateRequestSchema,
  WatchedDestinationConfigSchema,
  WatchedSourceActionSchema,
  WatchedSourceConfigSchema,
  WatchedSourceCreateRequestSchema,
  WatchedSourcePollResultSchema,
  WatchedSourceSchema,
  WatchedSourceUpdateRequestSchema,
  WebhookSecretRotateRequestSchema,
  WebhookSecretRotateResponseSchema,
} from './automation-schemas';

export const MAX_THUMBNAIL_TIMESTAMPS = 16;

/** Longest `engine` and `engineVersion` the contract reads: far over any id or version of the engines, so a longer value is a malformed request. */
const ENGINE_ID_MAX_LENGTH = 32;
const ENGINE_VERSION_MAX_LENGTH = 48;

export const ConversionOptionsSchema = {
  $id: 'https://easyconvert.local/schemas/conversion-options.json',
  type: 'object',
  [SERVER_ONLY_KEYWORD]: SERVER_ONLY_OPTION_KEYS,
  properties: {
    // Image & visual options
    quality: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description:
        'Image/lossy output quality factor (1-100). When omitted each codec uses its own default: JPEG 85, WebP 80, AVIF 60.',
    },
    optimizePng: {
      type: 'boolean',
      description:
        'Run lossless oxipng optimization on the encoded PNG output while preserving exact pixel values.',
    },
    width: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_OUTPUT_DIMENSION,
      description: 'Target image width in pixels.',
    },
    height: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_OUTPUT_DIMENSION,
      description: 'Target image height in pixels.',
    },
    fit: {
      type: 'string',
      enum: ['cover', 'contain', 'fill', 'inside', 'outside'],
      description: 'Image resize fit strategy.',
    },
    position: {
      type: 'string',
      enum: ['center', 'north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest', 'entropy', 'attention'],
      description: 'Gravity or strategy used with fit "cover" (default "center").',
    },
    crop: {
      type: 'object',
      additionalProperties: false,
      required: ['left', 'top', 'width', 'height'],
      properties: {
        left: { type: 'integer', minimum: 0, maximum: MAX_OUTPUT_DIMENSION },
        top: { type: 'integer', minimum: 0, maximum: MAX_OUTPUT_DIMENSION },
        width: { type: 'integer', minimum: 1, maximum: MAX_OUTPUT_DIMENSION },
        height: { type: 'integer', minimum: 1, maximum: MAX_OUTPUT_DIMENSION },
      },
      description: 'Explicit crop rectangle in upright (auto-oriented) pixel coordinates.',
    },
    kernel: {
      type: 'string',
      enum: ['lanczos3', 'lanczos2', 'mitchell', 'cubic', 'nearest', 'mks2021'],
      description:
        'Resampling kernel of a resize. Defaults to lanczos3. A downscale to half the size or less resamples in linear light with premultiplied alpha, whatever the kernel.',
    },
    stripMetadata: {
      type: 'boolean',
      description: 'Remove EXIF, XMP, and color profile metadata.',
    },
    background: {
      type: 'string',
      pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$',
      description:
        'Background colour as #rgb or #rrggbb. Fills transparency for outputs without alpha (JPEG, BMP, EPS/PS, EXR, Ultra HDR) and the bars of fit "contain"; defaults to white for outputs without alpha.',
    },
    dpi: {
      type: 'integer',
      minimum: 72,
      maximum: 600,
      description: 'Dots per inch resolution (72-600).',
    },
    layout: {
      type: 'boolean',
      description:
        'PDF to TXT: keep the physical page layout so table rows stay on one line. Defaults to false, which reads text in reading order (column after column).',
    },
    colorDepth: {
      type: 'integer',
      minimum: 1,
      maximum: 32,
      description: 'Color bit depth per channel or pixel.',
    },
    colors: {
      type: 'integer',
      minimum: 2,
      maximum: 256,
      description: 'Maximum palette color count for quantized outputs.',
    },
    palette: {
      type: 'boolean',
      description: 'Enable custom indexed palette generation.',
    },
    dither: {
      type: 'boolean',
      description: 'Enable dithering during color quantization.',
    },
    quantizer: {
      type: 'string',
      description: 'Color quantization algorithm identifier.',
    },
    ditherMethod: {
      type: 'string',
      description: 'Dithering algorithm identifier.',
    },
    useWebGpu: {
      type: 'boolean',
      description: 'Utilize WebGPU hardware compute pipelines when available.',
    },
    gpuAcceleration: {
      type: 'boolean',
      description: 'Enable GPU acceleration for transforms.',
    },
    falseColorSuppression: {
      oneOf: [
        { type: 'boolean' },
        { type: 'number', minimum: 0, maximum: 10 },
      ],
      description: 'Suppression intensity for Bayer demosaicing artifacts.',
    },
    allowEmbeddedPreview: {
      type: 'boolean',
      description: 'Extract or include embedded thumbnail preview.',
    },

    // RAW & HDR pipeline options
    demosaicMethod: {
      type: 'string',
      enum: ['amaze', 'rcd', 'ahd'],
      description: 'Bayer demosaicing algorithm.',
    },
    kelvin: {
      type: 'number',
      minimum: 1000,
      maximum: 25000,
      description: 'Correlated Color Temperature (CCT) in Kelvin.',
    },
    tint: {
      type: 'number',
      minimum: -150,
      maximum: 150,
      description: 'Green-Magenta tint offset along the Planckian locus.',
    },
    highlightReconstruction: {
      oneOf: [
        { type: 'boolean' },
        { type: 'string', enum: ['clip', 'blend', 'reconstruct'] },
      ],
      description: 'Recover clipped highlights using adjacent channel ratios.',
    },
    targetColorSpace: {
      type: 'string',
      enum: ['sRGB', 'display-p3', 'rec2020', 'linear'],
      description: 'Target output color space.',
    },
    outputDepth: {
      type: 'integer',
      enum: [8, 16, 32],
      description: 'Output bit depth per channel (8, 16, or 32-bit float).',
    },
    gainMap: {
      type: 'boolean',
      description: 'Embed ISO 21496-1 HDR gain map metadata.',
    },

    tiffCompression: {
      type: 'string',
      enum: ['deflate', 'lzw', 'none', 'jpeg'],
      description:
        'TIFF output compression. Defaults to deflate with a horizontal predictor (lossless); jpeg is lossy and used only when requested, and quality does not select it.',
    },
    toneMap: {
      type: 'string',
      enum: ['none', 'clip', 'bt2390'],
      description:
        'HDR to SDR rendering of OpenEXR, PQ or HLG tagged pictures and HDR video. bt2390 (default) compresses highlights with the ITU-R BT.2390 EETF toward a 100 cd/m2 display; clip cuts everything above SDR white; none keeps HDR and is accepted only for targets that hold it (AVIF, PNG, EXR, Ultra HDR).',
    },

    // CAD options
    outputUnit: {
      type: 'string',
      enum: ['mm', 'cm', 'm', 'in'],
      description:
        'Length unit of the result of a STEP or IGES conversion to STEP, IGES, STL or OBJ (default mm). STL and OBJ have no unit field, so the choice decides what their numbers mean: pick the unit your slicer or viewer expects. STEP and IGES results declare the unit they are written in.',
    },
    autocadVersion: {
      type: 'string',
      enum: [...AUTOCAD_VERSIONS],
      description:
        'AutoCAD release of the file written by DXF to DWG, DWG to DWG and DWG to DXF. The values are the AutoCAD release (25 and 26 are R2.5 and R2.6, 9 to 14 are R9 to R14, the others the year); no value writes AutoCAD 2000. The writer keeps every record of the drawing at 13, 14, 2000, 2004, 2007 and 2010, and a drawing it cannot write whole at one of them answers 422 with the records it would lose; every other value answers 422 with the reason. No file is written in another release. A drawing of a newer release saved as an older one says so in the warnings of the result.',
    },

    allLayouts: {
      type: 'boolean',
      description:
        'DWF only: convert every sheet (layout) of the file and not only the first one in plot order, which a viewer opens (default false). The sheets are the pages of the PDF; every other target writes one file for each sheet in a ZIP archive when the file has more than one.',
    },

    // Raster to SVG tracing
    vectorize: VECTORIZE_OPTIONS_SCHEMA,

    // Document & PDF options
    page: {
      type: 'integer',
      minimum: 1,
      description:
        'Single target page or frame index (1-indexed): the PDF page to rasterize or to convert to TXT, HTML, DOCX, XLSX, XLS, PPTX, PPT, RTF or DOC, or the frame of a multi-frame image (animated GIF/WebP, multi-page TIFF or HEIF) to convert to a single-image output.',
    },
    pages: pageSpecSchema('Page range expression for multi-page documents (e.g. "1-3,5", "2-", "-4"). A PDF converts only these pages to every target it offers, and a page the document does not have is refused with `invalid_pages`. PDF to PDF keeps the listed pages in the order written (qpdf page selection); PostScript holds one run of consecutive pages; for the other targets the other pages are not read, and the output counts the pages it holds (XLS and XLSX name a sheet for each page, PPTX and PPT write a slide for each, hOCR `ppageno` and ALTO `PHYSICAL_IMG_NR` number the pages of the file from its first).'),
    multiPageOutput: {
      type: 'string',
      enum: ['zip', 'first'],
      description: 'Packaging strategy for multi-page raster output: "zip" archive (default) or "first" page only.',
    },
    pageCount: {
      type: 'integer',
      minimum: 1,
      description: 'Expected total page count.',
    },
    password: {
      type: 'string',
      maxLength: MAX_PASSWORD_LENGTH,
      description: `Decryption or protection password, at most ${MAX_PASSWORD_LENGTH} characters. For an encrypted PDF it is the open password, or the owner password, which also lifts the owner restrictions on a PDF edit.`,
    },
    confirmEditRights: {
      type: 'boolean',
      description:
        'PDF watermark, merge, protect, unlock, split, extract, delete, reorder, rotate and optimize, in a graph node or in the watermark and protect options of a PDF output: set to true to confirm that you may edit the document. This lifts the owner restrictions of an encrypted PDF that the operation receives, when it has no open password or is opened with its user password; without it, or the owner password, such a request answers 422. The result is written without those restrictions. A pdf to pdf conversion reads the text of its source, which an encrypted source does not allow.',
    },
    passwords: {
      type: 'array',
      maxItems: MAX_PASSWORD_LIST_ITEMS,
      items: { type: ['string', 'null'], maxLength: MAX_PASSWORD_LENGTH },
      description: `Merge node: one entry per input node, in the order of \`input\` (null for an input that has none), at most ${MAX_PASSWORD_LIST_ITEMS} entries. Every PDF an input node produces takes that node's entry. A list of another length answers 422.`,
    },
    orientation: {
      type: 'string',
      enum: ['portrait', 'landscape'],
      description: 'Page rendering orientation.',
    },
    preserveTables: {
      type: 'boolean',
      description: 'Maintain table structures during text or markup extraction.',
    },
    language: {
      type: 'string',
      minLength: 2,
      maxLength: 16,
      pattern: '^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?$',
      description:
        'BCP 47 language of the document content (`en`, `ko`, `zh-Hant`), written to the language metadata of EPUB output. Left out, the language of the source is used, or recognised from the text when the script or common words make it clear; otherwise it is recorded as undetermined (`und`). A value that is not a language tag is a 400.',
    },
    ...OcrOptionProperties,
    clientEdgeMode: {
      type: 'boolean',
      description: 'Execute processing within client WebAssembly/WebGPU edge sandbox.',
    },
    margin: {
      type: 'string',
      enum: ['normal', 'narrow', 'wide'],
      description: 'Document page margin preset.',
    },
    validateMagicBytes: {
      type: 'boolean',
      description: 'Enforce fail-closed file header validation.',
    },

    // Data & Spreadsheet options
    delimiter: {
      type: 'string',
      maxLength: 5,
      description: 'Delimiter character for delimited text tables.',
    },
    encoding: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description:
        'WHATWG encoding label of delimited-text input (e.g. "euc-kr", "shift_jis", "windows-1252"). Detected from the BOM, the UTF-16 NUL pattern and the content when omitted.',
    },
    bom: {
      type: 'boolean',
      description: 'Prefix CSV/TSV output with a UTF-8 byte-order mark. Defaults to true for CSV and false for TSV.',
    },
    escapeFormulas: {
      type: 'boolean',
      default: true,
      description:
        'Prefix CSV/TSV cells that start with = + - @ TAB or CR (except plain numbers) with an apostrophe so spreadsheets do not evaluate them.',
    },
    hasHeaders: {
      type: 'boolean',
      description: 'Treat first row of table data as column header names.',
    },
    sheetMode: {
      type: 'string',
      enum: ['merged', 'split', 'index'],
      default: 'merged',
      description: 'Spreadsheet sheet output mode: merged multi-sheet table, split individual CSV files in ZIP, or single sheet by index.',
    },
    sheetIndex: {
      type: 'integer',
      minimum: 0,
      description: 'Zero-based worksheet index to extract in index mode.',
    },
    range: {
      type: 'string',
      enum: ['used', 'printArea'],
      default: 'used',
      description: 'Spreadsheet cell range to extract: all used cells or defined print area (_xlnm.Print_Area).',
    },
    lineEnding: {
      type: 'string',
      enum: ['lf', 'crlf'],
      default: 'lf',
      description: 'CSV row delimiter line ending format (LF vs CRLF).',
    },
    recalculate: {
      type: 'boolean',
      default: false,
      description: 'Recalculate spreadsheet formulas before export using headless office.',
    },

    // Archive options
    compressionLevel: {
      type: 'integer',
      minimum: ARCHIVE_COMPRESSION_LEVEL_MIN,
      maximum: ARCHIVE_COMPRESSION_LEVEL_MAX,
      description: 'Archive compression level (0-9).',
    },
    archiveCoder: {
      type: 'string',
      enum: ['lzma', 'lzma2', 'deflate', 'copy'],
      description: 'Archive compression algorithm.',
    },
    splitVolumeBytes: {
      type: 'integer',
      minimum: 1,
      description: 'Maximum volume part size in bytes for split multi-part archives.',
    },
    zstdDict: {
      oneOf: [
        { type: 'boolean' },
        { type: 'string', enum: ['data', 'office'] },
      ],
      description: 'Zstandard pre-trained dictionary identifier or toggle.',
    },
    useNative7z: {
      type: 'boolean',
      description: 'Use native 7-Zip CLI engine when available.',
    },
    solid: {
      type: 'boolean',
      description: 'Enable solid archive mode for multi-file packaging.',
    },
    collisionPolicy: {
      type: 'string',
      enum: ['rename', 'error', 'overwrite'],
      default: 'rename',
      description: 'Resolution strategy for archive entry name collisions.',
    },
    entries: {
      type: 'array',
      items: { type: 'string' },
      description: 'Glob patterns for selective extraction from archives.',
    },
    skipLinks: {
      type: 'boolean',
      default: false,
      description:
        'Extract archives that contain symbolic or hard links by leaving those entries out. By default such archives are rejected. The skipped entry names are reported in the result as skippedLinks.',
    },
    repair: {
      type: 'boolean',
      description: 'Attempt archive repair mode (supported for ZIP via zip -FF).',
    },
    requireResources: {
      type: 'boolean',
      default: false,
      description:
        'HTML to PDF: refuse a page with an image that cannot be loaded with a 400 error. By default the public http and https images of a page are fetched and embedded; an image that is refused (a private, loopback or link-local address), too large, too slow or not an image is left out of the PDF and reported as a warning in the result.',
    },

    // Audio options
    audioBitrate: {
      type: 'string',
      pattern: '^\\d+[kK]?$',
      description: 'Audio bitrate string (e.g. 128k, 192k, 320k).',
    },
    audioChannels: {
      type: 'string',
      enum: ['mono', 'stereo', '5.1', '7.1'],
      description: 'Audio channel layout.',
    },
    audioSampleRate: {
      type: 'integer',
      enum: [16000, 22050, 32000, 44100, 48000],
      description: 'Audio sample frequency in Hz.',
    },
    audioVolume: {
      type: 'number',
      minimum: 0,
      maximum: 200,
      description: 'Audio volume percentage adjustment (0-200).',
    },
    audio: {
      type: 'object',
      additionalProperties: false,
      description: 'Structured audio encoding, downmixing, and channel options.',
      properties: {
        codec: {
          type: 'string',
          enum: ['aac', 'mp3', 'opus', 'flac', 'vorbis', 'pcm_s16le', 'copy'],
          description: 'Audio compression, uncompressed PCM codec, or lossless stream copy.',
        },
        bitrateK: {
          type: 'integer',
          minimum: 8,
          maximum: 1024,
          description: 'Audio bitrate target in kilobits per second (kbps).',
        },
        channels: {
          type: 'integer',
          enum: [1, 2, 6, 8],
          description: 'Audio channel layout count (1=mono, 2=stereo, 6=5.1, 8=7.1).',
        },
        sampleRate: {
          type: 'integer',
          minimum: 8000,
          maximum: 192000,
          description: 'Audio sampling rate in Hertz.',
        },
        volume: {
          type: 'number',
          minimum: 0,
          maximum: 200,
          description: 'Audio volume percentage adjustment (0-200).',
        },
        downmix: {
          type: 'string',
          enum: ['itu-r-bs775'],
          description: 'ITU-R BS.775 surround-to-stereo downmixing matrix.',
        },
        loudness: {
          type: 'object',
          description:
            'Opt-in EBU R128 / ITU-R BS.1770-4 loudness normalisation in two passes: a measuring pass, then a linear gain. Needs a single audio track. Without values it normalises to -23 LUFS with a -1 dBTP ceiling.',
          properties: {
            preset: {
              type: 'string',
              enum: ['ebu-r128', 'streaming', 'podcast'],
              default: 'ebu-r128',
              description: 'Starting target: ebu-r128 = -23 LUFS / -1 dBTP / 7 LU, streaming = -14 LUFS / -1 dBTP / 11 LU, podcast = -16 LUFS / -1.5 dBTP / 11 LU.',
            },
            integrated: { type: 'number', minimum: -70, maximum: -5, description: 'Integrated loudness target in LUFS.' },
            truePeak: { type: 'number', minimum: -9, maximum: 0, description: 'True-peak ceiling in dBTP.' },
            lra: { type: 'number', minimum: 1, maximum: 50, description: 'Loudness range target in LU.' },
          },
          additionalProperties: false,
        },
        resampler: {
          type: 'string',
          enum: ['soxr', 'swr'],
          description:
            'Resampler for sample-rate changes. Unset uses soxr (precision 28) when the ffmpeg build has it and the default swresample otherwise, reported in the result metadata; an explicit soxr on a build without it answers 503.',
        },
        dither: {
          type: 'string',
          enum: ['none', 'rectangular', 'triangular', 'triangular_hp'],
          description: 'Dither for the reduction to 16-bit PCM output. Defaults to triangular_hp (high-pass shaped TPDF). Other codecs reject it.',
        },
        track: {
          oneOf: [
            { type: 'integer', minimum: 0 },
            { const: 'all' },
          ],
          description: 'Specific audio stream index to encode, or "all" streams.',
        },
      },
    },

    // Video options
    video: {
      type: 'object',
      additionalProperties: false,
      description: 'Structured video encoding and filter graph options.',
      properties: {
        codec: {
          type: 'string',
          enum: ['h264', 'hevc', 'vp9', 'av1', 'prores', 'copy'],
          description: 'Video compression codec standard, or lossless stream copy.',
        },
        profile: {
          type: 'string',
          description: 'Codec conformance profile (e.g. baseline, main, high).',
        },
        level: {
          type: 'string',
          description: 'Codec conformance level (e.g. 3.0, 4.1, 5.1).',
        },
        rateControl: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'crf'],
              properties: {
                mode: { const: 'crf' },
                crf: { type: 'number', minimum: 0, maximum: 63 },
                maxBitrateK: {
                  type: 'number',
                  minimum: 1,
                  description: 'Optional peak-bitrate cap in kbit/s (capped CRF): -maxrate with a buffer of twice that. Unset leaves the rate to quality alone.',
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'bitrateK'],
              properties: {
                mode: { const: 'vbr' },
                bitrateK: { type: 'number', minimum: 1 },
                maxrateK: { type: 'number', minimum: 1 },
                bufsizeK: { type: 'number', minimum: 1 },
                twoPass: {
                  type: 'boolean',
                  description:
                    'Encode in two passes (h264, hevc, vp9; software encoders) so the video bitrate lands closer to bitrateK. Costs about twice the encode time and counts both passes against the job timeout. Other codecs answer 400.',
                },
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['mode', 'bitrateK'],
              properties: {
                mode: { const: 'cbr' },
                bitrateK: { type: 'number', minimum: 1 },
              },
            },
          ],
          description: 'Video bitrate and quality rate control mode.',
        },
        preset: {
          type: 'string',
          description:
            'Encoding speed-to-compression preset. h264 and hevc: ultrafast, superfast, veryfast, faster, fast, medium (default), slow, slower or veryslow. av1: an integer from 0 (slowest) to 13, default 8. Other values answer an error.',
        },
        fps: {
          type: 'number',
          minimum: 1,
          maximum: 240,
          description: 'Output video frame rate in frames per second.',
        },
        crop: {
          type: 'object',
          additionalProperties: false,
          required: ['w', 'h', 'x', 'y'],
          properties: {
            w: { type: 'integer', minimum: 1, description: 'Cropped width in pixels.' },
            h: { type: 'integer', minimum: 1, description: 'Cropped height in pixels.' },
            x: { type: 'integer', minimum: 0, description: 'Horizontal coordinate offset.' },
            y: { type: 'integer', minimum: 0, description: 'Vertical coordinate offset.' },
          },
          description: 'Rectangular region crop bounding box.',
        },
        rotate: {
          type: 'integer',
          enum: [0, 90, 180, 270],
          description: 'Clockwise rotation angle in degrees.',
        },
        deinterlace: {
          type: 'boolean',
          description:
            'Deinterlace interlaced frames with bwdif in send_field mode: one progressive frame per field, so the output frame rate is twice the field-pair rate of the source.',
        },
        scale: {
          type: 'object',
          additionalProperties: false,
          properties: {
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
            fit: { type: 'string', enum: ['contain', 'cover', 'stretch'] },
          },
          description: 'Scaling dimension and aspect fit behavior.',
        },
      },
    },
    trim: {
      type: 'object',
      additionalProperties: false,
      properties: {
        start: { oneOf: [{ type: 'string' }, { type: 'number', minimum: 0 }], description: 'Start time offset (`HH:MM:SS.mmm` timestamp string or non-negative seconds as string or number).' },
        end: { oneOf: [{ type: 'string' }, { type: 'number', minimum: 0 }], description: 'End time offset (`HH:MM:SS.mmm` timestamp string or non-negative seconds as string or number).' },
      },
      description: 'Temporal clipping boundaries.',
    },
    subtitles: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      description:
        'Subtitle rendering and stream management options. Subtitles come from a stream of the input, chosen with `streamIndex`; an external subtitle file is not accepted, and `input` answers 400.',
      [SERVER_ONLY_KEYWORD]: ['input'],
      properties: {
        mode: {
          type: 'string',
          enum: ['burn', 'soft', 'extract'],
          description: 'Subtitle operation mode: burn into video filter, soft embed in container, or extract stream.',
        },
        streamIndex: {
          type: 'integer',
          minimum: 0,
          description: 'Subtitle stream index within the input, counted among its subtitle streams.',
        },
        format: {
          type: 'string',
          enum: ['srt', 'vtt', 'ass'],
          description: 'Target subtitle format when extracting or soft embedding.',
        },
      },
    },
    thumbnail: {
      type: 'object',
      additionalProperties: false,
      description: 'Video frame thumbnail extraction options, and the size, fit and page of a thumbnail task.',
      properties: {
        at: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_THUMBNAIL_TIMESTAMPS,
          items: { type: 'string', pattern: '^(?:\\d{1,5}(?:\\.\\d{1,6})?|(?:\\d{1,2}:)?\\d{1,2}:\\d{1,2}(?:\\.\\d{1,6})?)$' },
          description: `Timestamp strings or second offsets where thumbnails should be sampled (at most ${MAX_THUMBNAIL_TIMESTAMPS}).`,
        },
        format: {
          type: 'string',
          enum: ['jpg', 'png'],
          description: 'Output thumbnail image format.',
        },
        width: {
          type: 'integer',
          minimum: 16,
          maximum: 7680,
          description: 'Target thumbnail width in pixels.',
        },
        height: {
          type: 'integer',
          minimum: 16,
          maximum: 7680,
          description: 'Target thumbnail height in pixels (thumbnail task; the width and the height bound the picture, which `fit` places inside them).',
        },
        fit: {
          type: 'string',
          enum: ['cover', 'contain', 'fill', 'inside', 'outside'],
          description: 'How a thumbnail task places the picture within `width` x `height`: `inside` (default) keeps the whole picture and its proportions.',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: 'Page of a document (or frame of a multi-frame picture) a thumbnail task shows, 1-indexed; the first by default.',
        },
        accurate: {
          type: 'boolean',
          description: 'Whether to use sample-accurate seek instead of fast keyframe seek.',
        },
      },
    },
    packaging: {
      type: 'object',
      additionalProperties: false,
      required: ['format'],
      description: 'Adaptive bitrate (ABR) packaging options for HLS and MPEG-DASH.',
      properties: {
        format: {
          type: 'string',
          enum: [...PACKAGING_FORMATS],
          description: 'Streaming delivery packaging format standard.',
        },
        segmentSeconds: {
          type: 'integer',
          minimum: 2,
          maximum: 10,
          default: 4,
          description: 'Segment duration target in seconds (2..10).',
        },
        segmentType: {
          type: 'string',
          enum: ['ts', 'fmp4'],
          default: 'ts',
          description:
            'HLS segment container: MPEG-2 transport stream (ts) or fragmented MP4 / CMAF (fmp4, ISO/IEC 23000-19, with an EXT-X-MAP init section). MPEG-DASH always uses fmp4.',
        },
        ladder: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['height', 'bitrateK'],
            properties: {
              height: { type: 'integer', minimum: 144, maximum: 4320, description: 'Rung vertical resolution in pixels.' },
              bitrateK: { type: 'integer', minimum: 50, maximum: 50000, description: 'Video bitrate target in kbps.' },
              fps: { type: 'number', minimum: 1, maximum: 240, description: 'Video frame rate for this rung.' },
              audioBitrateK: { type: 'integer', minimum: 16, maximum: 1024, description: 'Audio bitrate target in kbps.' },
            },
          },
          description:
            'Multi-bitrate encoding ladder rungs. Defaults to 1080p, 720p, 480p if omitted. Rungs taller than the source are dropped, a rung never asks for more bitrate than the source carries, and each rung peaks at 1.07x its bitrate.',
        },
        masterPlaylistName: MASTER_PLAYLIST_NAME_SCHEMA,
        audioCodec: {
          type: 'string',
          enum: ['aac', 'opus'],
          description: 'Audio codec for packaged streams.',
        },
        videoCodec: {
          type: 'string',
          enum: ['h264', 'hevc', 'vp9', 'av1'],
          description: 'Video codec for packaged streams.',
        },
      },
      allOf: MANIFEST_EXTENSION_BY_FORMAT_SCHEMA,
    },
    videoResolution: {
      type: 'string',
      enum: ['original', '4k', '1080p', '720p', '480p', '360p'],
      description: 'Target video resolution preset.',
    },
    videoFps: {
      type: 'integer',
      enum: [24, 30, 60],
      description: 'Video frame rate in frames per second.',
    },
    videoCodec: {
      type: 'string',
      enum: ['h264', 'hevc', 'vp9', 'av1', 'copy'],
      description: 'Target video encoding codec, or lossless stream copy.',
    },
    videoBitrate: {
      type: 'integer',
      minimum: 1,
      description: 'Target video bitrate in bits per second.',
    },
    duration: {
      type: 'number',
      exclusiveMinimum: 0,
      maximum: 86400,
      description:
        'Longest output in seconds, applied as an output-side limit (-t). Must be more than 0 and not longer than the input; a longer value answers 400.',
    },
    engine: {
      type: 'string',
      minLength: 1,
      maxLength: ENGINE_ID_MAX_LENGTH,
      description:
        'The engine that converts, one of the engines `GET /api/formats?source=..&target=..` lists for the pair (`libreoffice`, `chrome`, `poppler`, `ffmpeg`, `7zip`, `librsvg`, `easyconvert` for the in-process converter, and the others the pair names). Left out, the pair\'s default engine runs and may fall back to the in-process converter; a named engine never falls back. An engine the pair does not list answers 422 with the code `engine_not_offered` and the list in `engines`. In a graph, the check runs when the node starts.',
    },
    engineVersion: {
      type: 'string',
      minLength: 1,
      maxLength: ENGINE_VERSION_MAX_LENGTH,
      description:
        'The version of `engine` the request expects, as the formats API shows it. One version of each engine is installed; any other answers 422 with the code `engine_version_unavailable` and the installed one in `installedVersion`. Needs `engine`.',
    },
    useFfmpeg: {
      type: 'boolean',
      description: 'Force FFmpeg processing pipeline.',
    },
    fastStart: {
      type: 'boolean',
      description:
        'Place the moov atom before the media data of mp4, mov and m4a output for progressive playback. Defaults to true for those containers; false leaves it at the end. true for any other container answers 400.',
    },
    aspectRatio: {
      description:
        'Display aspect ratio. A "W:H" string sets the display ratio without touching the pixels (setdar). The object form adds a mode: "pad" adds black bars and "crop" removes picture, both reshaping the frame to the ratio with even sizes. Terms are whole numbers up to 10000 and the ratio at most 10:1; anything else answers 400.',
      oneOf: [
        { type: 'string', pattern: '^[0-9]{1,5}:[0-9]{1,5}$' },
        {
          type: 'object',
          required: ['ratio'],
          properties: {
            ratio: { type: 'string', pattern: '^[0-9]{1,5}:[0-9]{1,5}$' },
            mode: { type: 'string', enum: ['dar', 'pad', 'crop'], default: 'dar' },
          },
          additionalProperties: false,
        },
      ],
    },
    disableHwaccel: {
      type: 'boolean',
      description: 'Disable GPU hardware acceleration.',
    },

    // Office & PDF export options
    pdfStandard: {
      type: 'string',
      enum: ['pdfa', 'pdfa-1b', 'pdfa-2b', 'pdfa-3b'],
      description:
        "PDF archival standard conformance level (set targetFormat to 'pdf', not 'pdfa'). Applies to Office and non-Office sources converted to PDF. The bare value 'pdfa' means pdfa-2b.",
    },
    pdfVersion: {
      type: 'string',
      description: 'Target PDF specification version.',
    },
    libreOfficeFilter: {
      type: 'string',
      enum: [...ALLOWED_LIBREOFFICE_FILTERS],
      description: 'Explicit LibreOffice export filter name.',
    },
    customFonts: {
      type: 'array',
      maxItems: MAX_CUSTOM_FONT_FACES,
      items: {
        oneOf: [
          { type: 'string', minLength: 1, maxLength: MAX_CUSTOM_FONT_KEY_LENGTH },
          {
            type: 'object',
            additionalProperties: false,
            required: ['storageKey'],
            properties: {
              storageKey: { type: 'string', minLength: 1, maxLength: MAX_CUSTOM_FONT_KEY_LENGTH },
              filename: { type: 'string', minLength: 1, maxLength: MAX_CUSTOM_FONT_FILENAME_LENGTH },
            },
          },
        ],
      },
      description: `Uploaded custom font bundle references (storage keys for TTF, OTF, or WOFF2 files, at most ${MAX_CUSTOM_FONT_FACES} faces) staged read-only for Office rendering.`,
    },
    losslessImageCompression: {
      type: 'boolean',
      description: 'Preserve lossless pixel compression during document export.',
    },
    imageDpi: {
      type: 'integer',
      minimum: 72,
      maximum: 1200,
      description:
        'Office to PDF: downsample embedded images to this resolution (72-1200). Defaults to keeping images at their source resolution.',
    },
    jpegQuality: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description:
        'Office to PDF: re-encode embedded JPEG images at this quality (1-100). Defaults to keeping the source JPEG stream byte for byte.',
    },
    watermark: {
      type: 'object',
      additionalProperties: false,
      description: 'PDF text or image watermarking options. Applies only to PDF outputs and PDF watermark graph tasks (non-PDF inputs answer 422).',
      properties: PdfWatermarkOptionsSchema.properties,
    },
    protect: {
      type: 'object',
      additionalProperties: false,
      description: 'PDF AES-256 encryption and permission restriction options.',
      properties: PdfProtectOptionsSchema.properties,
    },
    sign: {
      type: 'object',
      additionalProperties: false,
      [SERVER_ONLY_KEYWORD]: ['sealedSignCredentials'],
      description: 'PDF detached cryptographic signing options (`pdf.sign` node).',
      properties: PdfSignOptionsSchema.properties,
    },
    redact: { type: 'object', additionalProperties: false, description: 'PDF permanent content-redaction options (`pdf.redact` node).', properties: PdfRedactOptionsSchema.properties },
    capture: CaptureOptionsSchema,
    metadata: MetadataWriteOptionsSchema,
    pdfa: {
      type: 'object',
      additionalProperties: false,
      description: "PDF/A archival conversion options (set targetFormat to 'pdf', not 'pdfa').",
      properties: PdfAOptionsSchema.properties,
    },
    split: PdfSplitOptionsSchema,
    rotate: PdfRotateOptionsSchema,
    reorder: PdfReorderOptionsSchema,
    optimize: PdfOptimizeOptionsSchema,
  },
} as const;

export const PipelineTaskSchema = {
  $id: 'https://easyconvert.local/schemas/pipeline-task.json',
  type: 'object',
  required: ['operation'],
  properties: {
    name: {
      type: 'string',
      description: 'Task stage identifier or label.',
    },
    operation: {
      type: 'string',
      enum: PIPELINE_OPERATIONS,
      description: 'Pipeline stage operation.',
    },
    targetFormat: {
      type: 'string',
      description: 'Target format extension for this stage.',
    },
    options: {
      $ref: 'https://easyconvert.local/schemas/conversion-options.json',
      description: 'Stage-specific transformation or conversion options.',
    },
    credentialRef: {
      type: 'string',
      pattern: '^cred_[a-f0-9]{32}$',
      description: 'Opaque identifier reference to customer BYOS credentials stored in encrypted vault.',
    },
    remotePath: {
      type: 'string',
      description: 'Target remote object path or bucket prefix for import or export operations.',
    },
    url: {
      type: 'string',
      format: 'uri',
      description: 'Source or destination URL for import/url or export/url operations.',
    },
  },
} as const;

export const JobGraphSchema = {
  $id: 'https://easyconvert.local/schemas/job-graph.json',
  type: 'object',
  required: ['nodes'],
  properties: {
    failurePolicy: {
      type: 'string',
      enum: ['fail_fast', 'continue'],
      default: 'fail_fast',
      description: 'Failure handling policy across parallel execution branches.',
    },
    nodes: {
      type: 'object',
      minProperties: 1,
      propertyNames: {
        pattern: '^[a-z][a-z0-9_-]{0,63}$',
      },
      additionalProperties: {
        type: 'object',
        required: ['op'],
        properties: {
          op: {
            type: 'string',
            enum: [...GRAPH_OPERATIONS],
            description:
              'Operation type for this graph node. `import.base64` and `import.raw` decode inline payloads (up to 10 MiB). `import.swift` and `export.swift` transfer objects with OpenStack Swift. `thumbnail` makes one picture (JPEG, PNG or WebP) of the first page, or the page `options.thumbnail.page` names, of a document, or of a frame of a video (`options.thumbnail.at`), or of an image, within `options.thumbnail.width` x `height` as `options.thumbnail.fit` places it. `metadata` reads the metadata of its first input into `metadata.json` (the `MetadataReport` schema). `metadata.write` writes `options.metadata.set` into each input (JPEG, PNG, PDF, WebP, TIFF, MP4, or MP3) and preserves image pixels and media streams losslessly. `capture.website` (enabled by default; `CAPTURE_WEBSITE_ENABLED=false` turns it off, `GET /api/formats` reports `capture.website.enabled`, and where it is off the job is refused with a 422, code `capture_unavailable`, before anything is reserved) draws the public web page at `url` as a PDF, a PNG or a JPEG (`targetFormat`, `options.capture`); it takes no input, and its `url` is kept sealed.',
          },
          input: {
            description: 'Single upstream NodeId or array of upstream NodeIds. A merge node needs at least 2 distinct inputs.',
            oneOf: [
              {
                type: 'string',
                pattern: '^[a-z][a-z0-9_-]{0,63}$',
              },
              {
                type: 'array',
                items: {
                  type: 'string',
                  pattern: '^[a-z][a-z0-9_-]{0,63}$',
                },
                minItems: 1,
              },
            ],
          },
          storageKey: {
            type: 'string',
            description: 'Storage key for import.upload node.',
          },
          file: {
            type: 'string',
            writeOnly: true,
            description: 'Inline base64 bytes (for import.base64) or raw UTF-8 text (for import.raw), capped at 10 MiB.',
          },
          url: {
            type: 'string',
            format: 'uri',
            description: 'URL for import.url or export.url node, or the page a capture.website node draws (an http or https page on port 80 or 443).',
          },
          headers: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional HTTP headers for URL operations.',
          },
          method: {
            type: 'string',
            enum: ['PUT', 'POST'],
            description: 'HTTP method for export.url node.',
          },
          credentialRef: {
            type: 'string',
            pattern: '^cred_[a-f0-9]{32}$',
            description:
              'import.{s3,gcs,azure-blob,sftp,webdav} and export.{s3,gcs,azure-blob,sftp,webdav}: a credential saved for the account (`credentialRef`), which only its owner can use. Name this or `credentials`, not both. An unknown, expired, or mismatched reference is refused with 422 at submission.',
          },
          credentials: {
            type: 'object',
            writeOnly: true,
            additionalProperties: false,
            description:
              'Inline credentials sent with a BYOS storage node in place of `credentialRef`. Sealed when the job is accepted, opened only by the worker that runs the node, and never returned or logged. S3: `bucket`, `accessKeyId`, `secretAccessKey`, optional `sessionToken`, `region`, `endpoint`, `forcePathStyle`. GCS: `bucket`, optional `projectId`, `clientEmail`, `privateKey`, `serviceAccountKeyJson`, `endpoint`. Azure Blob: `storageAccount`, `containerName`, optional `accountKey`, `sasToken`, `connectionString`, `customEndpoint`. SFTP: `host`, `username`, `privateKey`, optional `port`, `passphrase`, `hostKey`, `basePath`. WebDAV: `url`, optional `username`, `password`, `basePath`. Private, loopback, or link-local endpoints are refused.',
            properties: {
              bucket: { type: 'string' },
              accessKeyId: { type: 'string' },
              secretAccessKey: { type: 'string' },
              sessionToken: { type: 'string' },
              region: { type: 'string' },
              endpoint: { type: 'string' },
              forcePathStyle: { type: 'boolean' },
              projectId: { type: 'string' },
              clientEmail: { type: 'string' },
              privateKey: { type: 'string' },
              serviceAccountKeyJson: { type: 'string' },
              storageAccount: { type: 'string' },
              containerName: { type: 'string' },
              accountKey: { type: 'string' },
              sasToken: { type: 'string' },
              connectionString: { type: 'string' },
              customEndpoint: { type: 'string' },
              host: { type: 'string' },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              username: { type: 'string' },
              password: { type: 'string' },
              passphrase: { type: 'string' },
              hostKey: { type: 'string' },
              basePath: { type: 'string' },
              url: { type: 'string' },
              container: { type: 'string' },
              storageUrl: { type: 'string' },
              authToken: { type: 'string' },
              authUrl: { type: 'string' },
              projectName: { type: 'string' },
              projectDomainName: { type: 'string' },
              userDomainName: { type: 'string' },
              prefix: { type: 'string' },
            },
          },
          key: {
            type: 'string',
            description: 'import.s3, import.gcs, import.azure-blob: the single object to bring in. Name `key` or `prefix`. Relative: no leading `/`, no `.` or `..` segment, at most 1024 bytes.',
          },
          prefix: {
            type: 'string',
            description:
              'import.{s3,gcs,azure-blob}: bring in objects whose key starts with this prefix (at most `maxObjects`; folder markers skipped). export.{s3,gcs,azure-blob}: literal key prefix placed before each file name; left out, files go to the container/bucket root.',
          },
          path: {
            type: 'string',
            description: 'import.sftp, import.webdav: the single file to bring in, relative to `basePath`. Name `path` or `directory`.',
          },
          directory: {
            type: 'string',
            description:
              'import.{sftp,webdav}: bring in files in this directory (at most `maxObjects`; hidden files and subdirectories skipped). export.{sftp,webdav}: target directory, relative to `basePath`.',
          },
          maxObjects: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 20,
            description:
              'import.{s3,gcs,azure-blob} with `prefix`, import.{sftp,webdav} with `directory`: maximum files to bring in. Exceeding `maxObjects` fails the node with `storage_too_many_objects` without truncation.',
          },
          targetFormat: {
            type: 'string',
            description: 'Target format extension for convert or archive.create.',
          },
          options: {
            $ref: 'https://easyconvert.local/schemas/conversion-options.json',
            description:
              'Transformation options for convert, ocr, optimize, archive.create and the PDF nodes: `watermark` (pdf.watermark), `protect` (pdf.protect), `sign` (pdf.sign), `redact` (pdf.redact), `password` and `confirmEditRights` (pdf.unlock and every PDF edit), `split` (pdf.split-pages), `pages` (pdf.extract-pages, pdf.delete-pages), `reorder` (pdf.reorder-pages), `rotate` (pdf.rotate-pages), `optimize` (optimize on a PDF), `thumbnail` (thumbnail), `metadata` (metadata.write) and `capture` (capture.website).',
          },
          entries: {
            type: 'array',
            items: { type: 'string' },
            description: 'Glob patterns for archive.extract entries.',
          },
          filename: {
            type: 'string',
            maxLength: 255,
            description: 'Output filename (required for import.base64 and import.raw), sanitized to a safe basename without path traversal.',
          },
          inputFormat: {
            type: 'string',
            description: 'Optional source format extension override.',
          },
          dependsOn: {
            description: 'Optional ordering-only upstream node ID or list of node IDs (no artifact forwarding).',
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' }, minItems: 1 },
            ],
          },
          inline: {
            type: 'boolean',
            description: 'export.internal: request inline Content-Disposition on kept download URLs for safe MIME types.',
          },
          archiveMultipleFiles: {
            type: 'boolean',
            description: 'export.internal or export.url: bundle multiple input files into one ZIP archive.',
          },
          ignoreError: {
            type: 'boolean',
            description: 'When true, a failure of this node does not fail the graph: only data `input` descendants are skipped, while `dependsOn`-only dependents and sibling branches continue.',
          },
        },
      },
    },
  },
} as const;

export const ProblemDetailsSchema = {
  $id: 'https://easyconvert.local/schemas/problem-details.json',
  type: 'object',
  required: ['type', 'title', 'status', 'detail', 'instance'],
  properties: {
    type: {
      type: 'string',
      format: 'uri',
      description: 'A URI reference identifying the problem type.',
    },
    title: {
      type: 'string',
      description: 'A short, human-readable summary of the problem type.',
    },
    status: {
      type: 'integer',
      description: 'The HTTP status code generated for this occurrence.',
    },
    detail: {
      type: 'string',
      description: 'A human-readable explanation specific to this occurrence.',
    },
    instance: {
      type: 'string',
      description: 'A URI reference identifying the specific occurrence.',
    },
    invalidParams: {
      type: 'array',
      description: 'List of invalid parameters for validation failures.',
      items: {
        type: 'object',
        required: ['name', 'reason'],
        properties: {
          name: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    code: { type: 'string', description: 'The cause of a refusal of a conversion, stable across releases, when the error that decided the answer names one (for example `engine_unavailable`).' },
    success: { type: 'boolean', description: 'Legacy compatibility flag (always false).' },
    error: { type: 'string', description: 'Legacy compatibility error message mirroring detail.' },
  },
} as const;

/** Members a PDF/A validation problem (HTTP 422) adds to the problem details. */
export const PdfaValidationProblemSchema = {
  $id: 'https://easyconvert.local/schemas/pdfa-validation-problem.json',
  type: 'object',
  required: ['profile', 'failedRules'],
  properties: {
    profile: {
      type: 'string',
      enum: ['pdfa-1b', 'pdfa-2b', 'pdfa-3b'],
      description: 'The PDF/A level the request asked for and the output was validated against.',
    },
    failedRules: {
      type: 'array',
      items: { type: 'string' },
      description: 'veraPDF rule IDs the output failed, as `<clause>-<test number>` (for example `6.2.11.4.1-1`).',
    },
  },
} as const;

export const JobResourceSchema = {
  $id: 'https://easyconvert.local/schemas/job-resource.json',
  type: 'object',
  properties: {
    success: {
      type: 'boolean',
      description: 'Job execution success indicator.',
    },
    jobId: {
      type: 'string',
      description: 'Unique job identifier.',
    },
    status: {
      type: 'string',
      enum: ['waiting', 'active', 'running', 'completed', 'failed', 'delayed', 'cancelled'],
      description: 'Current lifecycle state of the job (`running` while a job graph is executing).',
    },
    progress: {
      type: 'number',
      minimum: 0,
      maximum: 100,
      description: 'Percentage completion (0-100).',
    },
    sourceFormat: {
      type: 'string',
      description: 'Source format identifier.',
    },
    targetFormat: {
      type: 'string',
      description: 'Target format identifier.',
    },
    originalFilename: {
      type: 'string',
      description: 'Original uploaded filename.',
    },
    tag: {
      type: 'string',
      maxLength: 128,
      description: 'Optional caller-defined tag attached at submission.',
    },
    fileSize: {
      type: 'number',
      minimum: 0,
      description: 'File size in bytes.',
    },
    createdAt: {
      type: 'number',
      description: 'Timestamp of job creation in epoch milliseconds.',
    },
    processedOn: {
      type: 'number',
      description: 'Timestamp when processing started in epoch milliseconds.',
    },
    finishedOn: {
      type: 'number',
      description: 'Timestamp when processing completed or failed in epoch milliseconds.',
    },
    attemptsMade: {
      type: 'integer',
      minimum: 0,
      description: 'Number of execution attempts made.',
    },
    failedReason: {
      type: 'string',
      description: 'Reason for job failure if status is failed.',
    },
    failedCode: {
      type: 'string',
      description: 'Error class of a typed failure, for example InputPixelLimitError, or JobTimeoutError for a job that ran past its wall-clock deadline.',
    },
    failedStatus: {
      type: 'integer',
      description: 'HTTP status the same failure answers on the synchronous API, for example 413 when the input exceeds the pixel limit, or 504 when the job ran past its wall-clock deadline.',
    },
    retention: ResultRetentionSchema,
    ...EngineTraceProperties,
    ...DroppedStreamsProperties,
    ...ConversionWarningsProperties,
    result: {
      type: 'object',
      description: 'Job execution result metadata.',
      properties: {
        downloadUrl: { type: 'string', description: 'Path of the result; send it to `GET /api/storage/file/{key}` with the key.' },
        filename: { type: 'string', description: 'File name of the result.' },
        mimeType: { type: 'string' },
        size: { type: 'integer', description: 'Size of the result in bytes.' },
        durationMs: { type: 'number', description: 'Time the conversion took, in milliseconds.' },
        ...EngineTraceProperties,
        ...DroppedStreamsProperties,
        ...ConversionWarningsProperties,
        sourceFrameCount: {
          type: 'integer',
          minimum: 2,
          description: 'Frames or pages the source image holds; present only for multi-frame sources.',
        },
        frameUsed: {
          type: 'integer',
          minimum: 1,
          description: '1-based frame or page a single-image output was taken from; present only when one was chosen.',
        },
      },
    },
    tasks: {
      description: 'The submitted pipeline stages (an array), or for a job submitted as named tasks an object that reports each task under its name.',
      oneOf: [
        {
          type: 'array',
          description: 'Pipeline task stages.',
          items: {
            $ref: 'https://easyconvert.local/schemas/pipeline-task.json',
          },
        },
        {
          type: 'object',
          description: 'The report of each task of a job submitted as named tasks, by name.',
          additionalProperties: { $ref: 'https://easyconvert.local/schemas/task-report.json' },
        },
      ],
    },
    failedTask: {
      type: 'string',
      description: 'For a job submitted as named tasks that failed: the name of the task that failed it.',
    },
    nodes: {
      type: 'object',
      description: 'Per-node execution state of a job graph keyed by node ID, including `engine` and `engineVersion` when every conversion of the node ran on one engine, and the node\'s own `warnings` when its conversions left something out.',
      additionalProperties: { $ref: 'https://easyconvert.local/schemas/graph-node-report.json' },
    },
    logs: {
      type: 'array',
      description: 'Execution logs.',
      items: {
        type: 'string',
      },
    },
  },
} as const;

export const IdempotencyKeyHeaderSchema = {
  $id: 'https://easyconvert.local/schemas/idempotency-key-header.json',
  type: 'string',
  minLength: 1,
  maxLength: 255,
  pattern: String.raw`^[\x21-\x7E]{1,255}$`,
  description: 'Unique 1-255 character printable ASCII idempotency key for safe client retries.',
} as const;

export const OcrLanguageEntrySchema = {
  $id: 'https://easyconvert.local/schemas/ocr-language-entry.json',
  type: 'object',
  required: ['code', 'traineddata', 'name', 'script', 'direction', 'installed'],
  additionalProperties: false,
  properties: {
    code: { type: 'string', description: 'Short code to request the language by: its ISO 639-1 code, or the traineddata name when it has none.' },
    traineddata: { type: 'string', description: 'Name of the language data file without extension (`eng`, `chi_sim_vert`).' },
    name: { type: 'string', description: 'English name of the language.' },
    script: { type: 'string', description: 'ISO 15924 script code of the writing system (`Latn`, `Hang`, `Arab`).' },
    direction: { type: 'string', enum: ['ltr', 'rtl', 'ttb'], description: 'Direction text runs in; `ttb` is data trained on vertical lines.' },
    installed: { type: 'boolean', description: 'Whether this server has the language data. Read from the configured data directories once at start.' },
  },
} as const;

export const OcrLanguagesResponseSchema = {
  $id: 'https://easyconvert.local/schemas/ocr-languages-response.json',
  type: 'object',
  required: ['success', 'languages', 'maxLanguagesPerRequest'],
  additionalProperties: false,
  properties: {
    success: { type: 'boolean', const: true },
    languages: { type: 'array', items: { $ref: 'https://easyconvert.local/schemas/ocr-language-entry.json' } },
    maxLanguagesPerRequest: {
      type: 'integer',
      minimum: 1,
      description: 'Most languages one request may join with `+`.',
    },
  },
} as const;

export const ArchiveInspectResponseSchema = {
  $id: 'https://easyconvert.local/schemas/archive-inspect-response.json',
  type: 'object',
  required: [
    'format',
    'totalEntries',
    'totalUncompressedBytes',
    'totalCompressedBytes',
    'isEncrypted',
    'entries',
    'extractable',
    'unextractableReasons',
  ],
  properties: {
    format: { type: 'string', description: 'Detected archive format standard.' },
    totalEntries: { type: 'integer', minimum: 0, description: 'Total number of items in the archive.' },
    totalUncompressedBytes: { type: 'integer', minimum: 0, description: 'Sum of uncompressed file sizes in bytes.' },
    totalCompressedBytes: { type: 'integer', minimum: 0, description: 'Sum of compressed storage sizes in bytes.' },
    isEncrypted: { type: 'boolean', description: 'Whether archive or its entries require a password.' },
    extractable: {
      type: 'boolean',
      description:
        'False when extraction would refuse the archive because of links, unsafe paths, special entries or duplicate paths. Inspection reports these and never follows them.',
    },
    unextractableReasons: {
      type: 'array',
      items: { type: 'string' },
      description: 'One line per category that blocks extraction, with a count and the first offending entry.',
    },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'uncompressedSize', 'isEncrypted', 'isDirectory'],
        properties: {
          name: { type: 'string', description: 'Internal relative file or directory path.' },
          uncompressedSize: { type: 'integer', minimum: 0, description: 'Uncompressed size in bytes.' },
          compressedSize: { type: 'integer', minimum: 0, description: 'Compressed payload size in bytes.' },
          isEncrypted: { type: 'boolean', description: 'Whether this entry is password-protected.' },
          isDirectory: { type: 'boolean', description: 'Whether this entry represents a directory.' },
          modifiedAt: { type: 'string', description: 'ISO 8601 modification timestamp.' },
          crc32: { type: 'string', description: 'Hex-encoded CRC32 checksum.' },
          kind: {
            type: 'string',
            enum: ['symlink', 'hardlink', 'special'],
            description: 'Present for link and device/FIFO/socket entries. Links are never resolved.',
          },
          unsafePath: {
            type: 'boolean',
            description: 'The name is absolute, traverses with `..`, or is invalid. The name is reported verbatim.',
          },
          duplicate: { type: 'boolean', description: 'Another entry in the archive has the same path.' },
        },
      },
    },
  },
} as const;
