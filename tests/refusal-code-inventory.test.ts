import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import en from '../messages/en.json';
import { refusalCodeOf, type ConversionRefusalCode } from '../src/lib/refusal-codes';
import { WEB_TOOL_REFUSAL_CODES, WebToolRefusal, type WebToolRefusalCode } from '../src/lib/tools/web-tools';

/**
 * Every error class a conversion can throw names its cause by a `refusalCode` it declares or inherits: the subclasses of
 * ConversionFailedError and the other classes that declare one, found by scanning src. The table is the code each class
 * answers, written out, so a new class or a changed parent fails here until the table names what the class answers.
 */

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const PACKAGES = path.join(ROOT, 'packages');

const EXPECTED_CODES: Record<string, ConversionRefusalCode> = {
  ArchiveEntryCollisionError: 'archive_entry_collision',
  CaptureFailedError: 'capture_failed',
  CaptureTargetBlockedError: 'capture_target_blocked',
  CaptureUnavailableError: 'capture_unavailable',

  ArchiveNotEncryptedError: 'conversion_failed',
  AudioResampleError: 'conversion_failed',
  AudioResampleFaultError: 'conversion_failed',
  AvifEncoderFailedError: 'conversion_failed',
  AvifEncoderFaultError: 'conversion_failed',
  JpegliEncoderFailedError: 'conversion_failed',
  JpegliEncoderFaultError: 'conversion_failed',
  BmpDecodeError: 'conversion_failed',
  CadGeometryError: 'conversion_failed',
  CffCharStringError: 'conversion_failed',
  CffFormatError: 'conversion_failed',
  ColourTagError: 'conversion_failed',
  ConversionFailedError: 'conversion_failed',
  CpuTaskAbortedError: 'conversion_failed',
  DataRepresentationError: 'conversion_failed',
  DjvuComponentSizeError: 'conversion_failed',
  DjvuIncludeStructureError: 'conversion_failed',
  DocumentFormatError: 'conversion_failed',
  EdgeStorageQuotaError: 'conversion_failed',
  EdgeUnsupportedError: 'conversion_failed',
  FlacInputError: 'conversion_failed',
  FontCoverageError: 'conversion_failed',
  FontOutlinesMissingError: 'conversion_failed',
  GraphExportError: 'conversion_failed',
  GraphStateCorruptError: 'conversion_failed',
  IccProfileError: 'conversion_failed',
  IcnsDecodeError: 'conversion_failed',
  IcoDecodeError: 'conversion_failed',
  InvalidConversionOutputError: 'conversion_failed',
  InvalidCustomHeaderError: 'conversion_failed',
  InvalidRawSensorError: 'conversion_failed',
  InvalidSheetIndexError: 'conversion_failed',
  InvalidUnicodeTextError: 'conversion_failed',
  LegacyOfficeFormatError: 'conversion_failed',
  LoudnessMeasurementError: 'conversion_failed',
  LoudnessReportMissingError: 'conversion_failed',
  MacFontContainerError: 'conversion_failed',
  MarkdownSanitizationError: 'conversion_failed',
  MetadataFieldError: 'metadata_field_invalid',
  MetadataWriteUnsupportedError: 'metadata_write_unsupported',
  NoAudioStreamError: 'conversion_failed',
  NoVideoStreamError: 'conversion_failed',
  OcrMarkupError: 'conversion_failed',
  OcrPreprocessError: 'conversion_failed',
  OcrPreprocessFaultError: 'conversion_failed',
  OpenExrDecodeError: 'conversion_failed',
  ParquetFormatError: 'conversion_failed',
  ParquetUnsupportedError: 'conversion_failed',
  ParquetValueError: 'conversion_failed',
  PdfLayoutLimitError: 'conversion_failed',
  OfficePackageUnreadableError: 'conversion_failed',
  PdfPageFrameError: 'conversion_failed',
  PdfPageRenderError: 'conversion_failed',
  PdfStructureError: 'conversion_failed',
  PdfTextGeometryError: 'conversion_failed',
  PdfTextUnmappedError: 'conversion_failed',
  RawDecodeError: 'conversion_failed',
  RocketBookFormatError: 'conversion_failed',
  RtfHoldsNoTextError: 'conversion_failed',
  SvgFontFormatError: 'conversion_failed',
  SvgPathDataError: 'conversion_failed',
  SandboxOutputKindError: 'conversion_failed',
  SandboxOutputMissingError: 'conversion_failed',
  SharpSandboxFailedError: 'conversion_failed',
  SvgSanitizationError: 'conversion_failed',
  TooManyMediaStreamsError: 'conversion_failed',
  UnknownArtifactFormatError: 'conversion_failed',
  UnsupportedMobiEncodingError: 'conversion_failed',
  UnsupportedRawCompressionError: 'conversion_failed',
  WatermarkFontError: 'conversion_failed',
  Woff2FormatError: 'conversion_failed',
  WorkerOutputMissingError: 'conversion_failed',

  EmptyAudioInputError: 'empty_file',

  EngineNotOfferedError: 'engine_not_offered',
  EngineVersionNotOfferedError: 'engine_version_unavailable',

  ImportBudgetExceededError: 'import_budget_exceeded',

  StorageCredentialNotFoundError: 'storage_credential_not_found',
  StorageAccessDeniedError: 'storage_access_denied',
  StorageEndpointBlockedError: 'storage_endpoint_blocked',
  StorageObjectNotFoundError: 'storage_object_not_found',
  StorageTooManyObjectsError: 'storage_too_many_objects',
  StorageUnavailableError: 'storage_unavailable',
  StorageObjectTooLargeError: 'input_over_limit',

  NodeQuotaExceededError: 'quota_exceeded',

  ArchiveEncryptedHeaderError: 'encrypted_input',
  EncryptedOfficeDocumentError: 'encrypted_input',
  PdfPasswordListError: 'encrypted_input',
  PdfPermissionDeniedError: 'encrypted_input',
  SuiteEncryptedDocumentError: 'encrypted_input',

  ArchiveEncryptionUnavailableError: 'engine_unavailable',
  CadGeometryUnavailableError: 'engine_unavailable',
  ComplexScriptRequiresNativeEngineError: 'engine_unavailable',
  CpuPoolOverloadedError: 'engine_unavailable',
  EngineMissingError: 'engine_unavailable',
  EngineUnavailableError: 'engine_unavailable',
  NativeRenameUnsupportedError: 'engine_unavailable',
  OcrEngineUnavailableError: 'engine_unavailable',
  OnnxLayoutFailedError: 'engine_unavailable',
  OnnxLayoutUnavailableError: 'engine_unavailable',
  OnnxOcrFailedError: 'engine_unavailable',
  OnnxOcrUnavailableError: 'engine_unavailable',
  OcrLanguageDataMissingError: 'engine_unavailable',
  OcrLanguageUnavailableError: 'engine_unavailable',
  OcrGeometryUnavailableError: 'engine_unavailable',
  ParquetCodecUnavailableError: 'engine_unavailable',
  QueueUnavailableError: 'engine_unavailable',
  RawEngineRequiredError: 'engine_unavailable',
  SandboxUnavailableError: 'engine_unavailable',

  CadExpansionLimitError: 'input_over_limit',
  DataLimitExceededError: 'input_over_limit',
  DecompressionLimitError: 'input_over_limit',
  InputPixelLimitError: 'input_over_limit',
  OcrTextLayerLimitError: 'input_over_limit',
  OcrWorkLimitError: 'input_over_limit',
  PayloadLimitError: 'input_over_limit',
  PdfPageRenderLimitError: 'input_over_limit',
  RasterFallbackTooLargeError: 'input_over_limit',
  ShapingLimitError: 'input_over_limit',
  SheetLimitError: 'input_over_limit',
  Woff2LimitError: 'input_over_limit',

  InvalidPageRangeError: 'invalid_pages',

  InvalidArchivePasswordError: 'invalid_password',

  CompoundFileStructureError: 'malformed_input',
  CorruptStreamError: 'malformed_input',
  DataEncodingError: 'malformed_input',
  DataParseError: 'malformed_input',
  InvalidSubtitleInputError: 'malformed_input',
  MediaProbeError: 'malformed_input',
  SevenZipStructureError: 'malformed_input',
  UnopenableArchiveError: 'malformed_input',
  UnprocessableFontInputError: 'malformed_input',
  UnreadableArchiveError: 'malformed_input',

  MissingVolumeError: 'missing_volume',

  CustomFontError: 'option_not_supported',
  InvalidMediaOptionError: 'option_not_supported',
  OcrLanguageUnknownError: 'option_not_supported',
  UnsupportedOptionError: 'option_not_supported',

  ArchivePasswordRequiredError: 'password_required',
  PdfPasswordRequiredError: 'password_required',

  FileExtensionSpoofError: 'spoofed_file',

  CpuTaskTimeoutError: 'timeout',
  DjvuDrawTimeoutError: 'timeout',
  JobTimeoutError: 'timeout',

  PdfAValidationError: 'pdf_postprocess_failed',
  PdfPostprocessError: 'pdf_postprocess_failed',

  UnsafeArchiveError: 'unsafe_archive',

  ArchiveInputUnprocessableError: 'unsupported_input',
  RefusedMediaInputError: 'unsupported_input',
  UnprocessableCadInputError: 'unsupported_input',
  UnprocessableMediaInputError: 'unsupported_input',
  UnsupportedDwgVersionError: 'unsupported_input',
  UnsupportedHwpVersionError: 'unsupported_input',
  UnsupportedMediaCodecError: 'unsupported_input',

  UnsupportedArchiveMethodError: 'unsupported_method',

  UnsupportedTargetError: 'unsupported_pair',
};

/** Error classes whose `refusalCode` comes from a closed constructor-argument list rather than a single static literal. */
const EXPECTED_DYNAMIC_CODES: Record<
  string,
  { codes: readonly ConversionRefusalCode[]; make: (code: ConversionRefusalCode) => Error }
> = {
  WebToolRefusal: {
    codes: [
      'file_required',
      'empty_file',
      'too_few_files',
      'too_many_files',
      'input_over_limit',
      'unsupported_input',
      'invalid_options',
      'spoofed_file',
    ],
    make: (code) => new WebToolRefusal(400, code as WebToolRefusalCode, 'x'),
  },
};

interface ScannedClass {
  file: string;
  parent: string;
  exported: boolean;
  declaresCode: boolean;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') return [];
      return sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

function packageSourceFiles(): string[] {
  if (!fs.existsSync(PACKAGES)) return [];
  return fs
    .readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(PACKAGES, entry.name, 'src')))
    .flatMap((entry) => sourceFiles(path.join(PACKAGES, entry.name, 'src')));
}

/** A class with a parent, at any indentation, exported or not, `default` or `abstract`; its body ends at the brace of its own indentation. */
const CLASS_DECLARATION = /^([ \t]*)(export (?:default )?)?(?:abstract )?class (\w+) extends (\w+)[^{]*\{([\s\S]*?)^\1\}/gm;
/** A `refusalCode` field or getter of a class: a member at the start of a line that is assigned or computed, not an optional type field. */
const CODE_DECLARATION = /^[ \t]*(?:(?:public|protected|private|override|readonly|static|declare)[ \t]+)*(?:refusalCode\b[^;\n=]*=(?!=)|get[ \t]+refusalCode[ \t]*\()/gm;

const sources = [...sourceFiles(SRC), ...packageSourceFiles()].map((file) => ({ file, text: fs.readFileSync(file, 'utf-8') }));

function scanClasses(): { classes: Map<string, ScannedClass>; declarationsInClasses: number } {
  const classes = new Map<string, ScannedClass>();
  let declarationsInClasses = 0;
  for (const { file, text } of sources) {
    for (const match of text.matchAll(CLASS_DECLARATION)) {
      const declarations = match[5].match(CODE_DECLARATION)?.length ?? 0;
      declarationsInClasses += declarations;
      classes.set(match[3], { file, parent: match[4], exported: match[2] !== undefined, declaresCode: declarations > 0 });
    }
  }
  return { classes, declarationsInClasses };
}

const { classes, declarationsInClasses } = scanClasses();

function isCoded(name: string): boolean {
  if (name === 'ConversionFailedError') return true;
  const scanned = classes.get(name);
  return scanned !== undefined && (scanned.declaresCode || isCoded(scanned.parent));
}

const CODED = [...classes.keys()].filter(isCoded).sort();

/** Arguments one of the constructors of these classes accepts: a message, names, numbers or a page list. */
const CONSTRUCTOR_ARGUMENTS: unknown[][] = [['x'], ['x', 'x'], ['x', 'x', 'x'], [1, 1, 1], [[1]], []];

const MODULE_IMPORT_TIMEOUT_MS = 30_000;
const loadedModules = new Map<string, Record<string, new (...args: unknown[]) => Error>>();

async function instanceOf(name: string, scanned: ScannedClass): Promise<Error> {
  let exports = loadedModules.get(scanned.file);
  if (!exports) {
    exports = (await import(scanned.file)) as Record<string, new (...args: unknown[]) => Error>;
    loadedModules.set(scanned.file, exports);
  }
  for (const args of CONSTRUCTOR_ARGUMENTS) {
    try {
      return new exports[name](...args);
    } catch {
      // A constructor that needs another form of arguments.
    }
  }
  throw new Error(`${name} accepts none of the argument forms`);
}

describe('every coded error class answers the code the table names', () => {
  beforeAll(async () => {
    const uniqueFiles = new Set(
      CODED.filter((name) => classes.get(name)?.exported).map((name) => classes.get(name)!.file)
    );
    for (const file of uniqueFiles) {
      if (!loadedModules.has(file)) {
        loadedModules.set(file, (await import(file)) as Record<string, new (...args: unknown[]) => Error>);
      }
    }
  }, MODULE_IMPORT_TIMEOUT_MS);

  it('finds every refusalCode declaration in src and packages inside a scanned class', () => {
    const declarations = sources.reduce((count, { text }) => count + (text.match(CODE_DECLARATION)?.length ?? 0), 0);
    expect(declarations).toBeGreaterThan(30);
    expect(declarationsInClasses).toBe(declarations);
  });

  it('the table lists exactly the coded classes in src and packages', () => {
    const staticNames = Object.keys(EXPECTED_CODES);
    const dynamicNames = Object.keys(EXPECTED_DYNAMIC_CODES);
    expect(staticNames.filter((name) => name in EXPECTED_DYNAMIC_CODES)).toEqual([]);
    expect(CODED).toEqual([...staticNames, ...dynamicNames].sort());
  });

  it.each(CODED.filter((name) => classes.get(name)?.exported && !(name in EXPECTED_DYNAMIC_CODES)))('%s', async (name) => {
    expect(refusalCodeOf(await instanceOf(name, classes.get(name)!))).toBe(EXPECTED_CODES[name]);
  });

  it('verifies every parameterized code of WebToolRefusal', () => {
    expect([...WEB_TOOL_REFUSAL_CODES].sort()).toEqual([...EXPECTED_DYNAMIC_CODES.WebToolRefusal.codes].sort());
    for (const code of EXPECTED_DYNAMIC_CODES.WebToolRefusal.codes) {
      expect(refusalCodeOf(EXPECTED_DYNAMIC_CODES.WebToolRefusal.make(code)), code).toBe(code);
    }
  });

  it.each(CODED.filter((name) => !classes.get(name)?.exported))('%s, a module-local class, inherits the code of its parent', (name) => {
    const scanned = classes.get(name)!;
    expect(scanned.declaresCode).toBe(false);
    expect(EXPECTED_CODES[name]).toBe(EXPECTED_CODES[scanned.parent]);
  });
});

describe('every problem type the server sends has a sentence', () => {
  const PROBLEM_REFERENCE = /\$\{PROBLEM_TYPE_BASE\}|PROBLEM_TYPE_BASE \+ '/g;
  const PROBLEM_NAME = /(?:\$\{PROBLEM_TYPE_BASE\}|PROBLEM_TYPE_BASE \+ ')([a-z][a-z0-9-]*)/g;
  const lines = sources.flatMap(({ text }) => text.split('\n'));
  const sent = [...new Set(lines.flatMap((line) => [...line.matchAll(PROBLEM_NAME)].map((match) => match[1])))].sort();

  it('finds the problem types of the shared helpers and of the conversion errors', () => {
    expect(sent).toEqual(expect.arrayContaining(['payload-too-large', 'engine-unavailable', 'missing-archive-volume']));
  });

  it('reads a literal name after every problem reference in src', () => {
    const unnamed = lines.filter((line) => (line.match(PROBLEM_REFERENCE)?.length ?? 0) !== (line.match(PROBLEM_NAME)?.length ?? 0));
    expect(unnamed).toEqual([]);
  });

  it.each(sent)('%s', (name) => {
    expect(Object.hasOwn(en.errors.problems, name)).toBe(true);
  });
});
