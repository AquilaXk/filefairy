import { refusalCodeOf, type ConversionRefusalCode } from './refusal-codes';

export class ConversionFailedError extends Error {
  readonly refusalCode: ConversionRefusalCode = 'conversion_failed';
  /** Whether another attempt may end otherwise: a verdict on the input is final, so a typed failure is not, unless it says so. */
  readonly retryable: boolean = false;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConversionFailedError';
  }
}

/**
 * Marker base of every failure that means "this worker lacks the tool" (an engine, binary or codec) rather than
 * "this input is bad". A worker pool can be mixed, so a queued job that fails with one is retried on another
 * worker. Every error class named like a missing tool must extend it; a test scans the source tree for that.
 */
export class EngineMissingError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'engine_unavailable';
  override readonly retryable: boolean = true;
  constructor(message: string) {
    super(message);
    this.name = 'EngineMissingError';
  }
}

export class FileExtensionSpoofError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'spoofed_file';
  constructor(message: string) {
    super(message);
    this.name = 'FileExtensionSpoofError';
  }
}

export class OcrEngineUnavailableError extends EngineMissingError {
  constructor(message: string) {
    super(message);
    this.name = 'OcrEngineUnavailableError';
  }
}

/** An image handed to OCR preprocessing is malformed, inconsistent or beyond its limits. */
export class OcrPreprocessError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'OcrPreprocessError';
  }
}

/** A buffer, a size or a channel count of OCR page preparation disagrees with another: a broken invariant of the server's code, not a verdict on the page. */
export class OcrPreprocessFaultError extends OcrPreprocessError {
  readonly status = SERVER_FAULT_STATUS;

  constructor(message: string) {
    super(message);
    this.name = 'OcrPreprocessFaultError';
  }
}

export class UnsupportedTargetError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'unsupported_pair';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedTargetError';
  }
}

export class ArchiveEncryptionUnavailableError extends EngineMissingError {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveEncryptionUnavailableError';
  }
}

/** A password-protected archive came out of the archiver without encryption and was discarded. */
export class ArchiveNotEncryptedError extends ConversionFailedError {
  constructor(message = 'Archive was written without encryption.') {
    super(message);
    this.name = 'ArchiveNotEncryptedError';
  }
}

/**
 * An archive the service understands but cannot or will not read as sent: it needs a password the request lacks or got
 * wrong, or it uses a method or work factor this engine does not decode. The input is intact, so the routes answer
 * HTTP 422 (through `status`) like the password errors of a PDF, not the 400 of a malformed input.
 */
export class ArchiveInputUnprocessableError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'unsupported_input';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveInputUnprocessableError';
  }
}

/** The archive is encrypted and the request carried no password. */
export class ArchivePasswordRequiredError extends ArchiveInputUnprocessableError {
  override readonly refusalCode: ConversionRefusalCode = 'password_required';
  constructor(message: string) {
    super(message);
    this.name = 'ArchivePasswordRequiredError';
  }
}

/** The request carried a password that does not decrypt the archive. */
export class InvalidArchivePasswordError extends ArchiveInputUnprocessableError {
  override readonly refusalCode: ConversionRefusalCode = 'invalid_password';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidArchivePasswordError';
  }
}

/**
 * An archive names a compression method, filter or key derivation this engine does not decode, or asks for more work
 * than it accepts. The archive is intact, so the routes answer HTTP 422; the bytes are never passed on undecoded.
 */
export class UnsupportedArchiveMethodError extends ArchiveInputUnprocessableError {
  override readonly refusalCode: ConversionRefusalCode = 'unsupported_method';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedArchiveMethodError';
  }
}

export class UnsupportedOptionError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'option_not_supported';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedOptionError';
  }
}

/** Input bytes that are not valid text in the detected or requested character encoding. */
export class DataEncodingError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  constructor(message: string) {
    super(message);
    this.name = 'DataEncodingError';
  }
}

/** Where a structured-data parse error was found; all positions are 1-based. */
export interface DataErrorLocation {
  /** Physical line of the input text. */
  line?: number;
  column?: number;
  /** Record of a delimited table, counting the header record as row 1. */
  row?: number;
}

/** Structured-data input (CSV, JSON, NDJSON, YAML, TOML, XML) that does not parse. */
export class DataParseError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  readonly line?: number;
  readonly column?: number;
  readonly row?: number;

  constructor(message: string, location: DataErrorLocation = {}) {
    super(message);
    this.name = 'DataParseError';
    this.line = location.line;
    this.column = location.column;
    this.row = location.row;
  }
}

/**
 * A graph `import.url` node whose owner has no bytes left today for link imports (docs/policy-decisions.md, entry 15). A
 * retry finds the same budget, so the node fails at once.
 */
export class ImportBudgetExceededError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'import_budget_exceeded';
  readonly status = 429;
  constructor(message: string) {
    super(message);
    this.name = 'ImportBudgetExceededError';
  }
}

/** Structured-data input that exceeds a safety cap: entity or alias expansion, expanded size, nesting depth. */
export class DataLimitExceededError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'input_over_limit';
  constructor(message: string) {
    super(message);
    this.name = 'DataLimitExceededError';
  }
}

/** A parsed value that the target data format cannot represent (TOML null, JSON infinity, XML control characters). */
export class DataRepresentationError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'DataRepresentationError';
  }
}

/** The OCR language of a request cannot be used: its code is unknown, or its data is not installed on this worker. */
export abstract class OcrLanguageUnavailableError extends OcrEngineUnavailableError {
  protected constructor(message: string) {
    super(message);
    this.name = 'OcrLanguageUnavailableError';
  }
}

/**
 * The code names no language of the table, joins too many, or mixes `auto` with another: a verdict on the request
 * (`option_not_supported`, 400) that no other worker changes, so it is final.
 */
export class OcrLanguageUnknownError extends OcrLanguageUnavailableError {
  override readonly refusalCode: ConversionRefusalCode = 'option_not_supported';
  override readonly retryable: boolean = false;
  readonly status = HTTP_BAD_REQUEST;

  constructor(message: string) {
    super(message);
    this.name = 'OcrLanguageUnknownError';
  }
}

/** The language is known but its data is not installed here (`engine_unavailable`, 503), which another worker may have, so it is retryable. */
export class OcrLanguageDataMissingError extends OcrLanguageUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'OcrLanguageDataMissingError';
  }
}

export class CadGeometryUnavailableError extends EngineMissingError {
  constructor(message: string) {
    super(message);
    this.name = 'CadGeometryUnavailableError';
  }
}

export class SvgSanitizationError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'SvgSanitizationError';
  }
}

/** CAD input whose geometry data is malformed (a knot vector that decreases, the wrong number of knots). Maps to HTTP 400. */
export class CadGeometryError extends ConversionFailedError {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CadGeometryError';
  }
}

/**
 * A drawing that is intact but expands past what the engine draws: blocks inserted into blocks, or arrays of them, that
 * would visit more entities, strokes, points or text than the budget. Maps to HTTP 422.
 */
export class CadExpansionLimitError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'input_over_limit';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'CadExpansionLimitError';
  }
}

/**
 * A CAD drawing that is intact (or looks intact) but that this engine cannot read: a DWG release the reader does not decode
 * reliably, or a drawing the reader refused. The request was understood, so the routes answer HTTP 422 (through `status`)
 * like the other inputs that are understood and not processable. It is not an `EngineMissingError`: another worker would
 * refuse the same file, so the queue does not retry it.
 */
export class UnprocessableCadInputError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'unsupported_input';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'UnprocessableCadInputError';
  }
}

/**
 * A font file whose container looks right but that cannot be converted: a Type 1 font with no outlines, or one that FontForge reads
 * only in part. The file is intact enough to be read and the engine is installed, so the verdict is the file's: 422, not the 400 of a
 * malformed container, and not an `EngineMissingError`, so the queue does not retry it on another worker.
 */
export class UnprocessableFontInputError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'UnprocessableFontInputError';
  }
}

/** A DWG whose release code (`AC1009`, `AC1033`, ...) names a release the DWG reader does not decode reliably, or one that is newer than the reader knows. */
export class UnsupportedDwgVersionError extends UnprocessableCadInputError {
  /** The six-character release code at the start of the file. */
  readonly magic: string;
  constructor(message: string, magic: string) {
    super(message);
    this.name = 'UnsupportedDwgVersionError';
    this.magic = magic;
  }
}

/**
 * True for the failures that say "the file is intact but this engine cannot convert it" and answer HTTP 422 through `status`: an
 * encrypted office document or PDF, an archive's password and method errors, a CAD file the readers refuse, a font that cannot be read, an audio file with no samples
 * and a media upload that is a playlist or a reference list.
 */
export function isUnprocessableInputError(error: unknown): error is ConversionFailedError & { readonly status: number } {
  return (
    error instanceof EncryptedOfficeDocumentError ||
    error instanceof ArchiveInputUnprocessableError ||
    error instanceof UnprocessableCadInputError ||
    error instanceof UnprocessableFontInputError ||
    error instanceof EmptyAudioInputError ||
    error instanceof RefusedMediaInputError ||
    error instanceof InvalidSubtitleInputError
  );
}

const HTTP_BAD_REQUEST = 400;
const HTTP_SERVICE_UNAVAILABLE = 503;
/** The status a class declares for a fault of the server's own code or tools, as against a verdict on the request. */
export const SERVER_FAULT_STATUS = 500;

/** What a typed failure declares about itself: the HTTP status it is answered with and its refusal code. */
export interface TypedFailure {
  status: number;
  code: ConversionRefusalCode;
}

/**
 * The status and code of a typed failure, an error whose class declares a refusal code (`ConversionFailedError`, the classes
 * under it, and the archive errors that declare one). The status is the one its class declares; without one, a missing tool
 * (`EngineMissingError`) is 503, since another worker may have it, and any other typed failure is a 400 refusal of the input.
 * Undefined for an untyped error. The routes answer with this status and the queue records it as `failedStatus`.
 */
export function typedFailureOf(error: unknown): TypedFailure | undefined {
  const code = refusalCodeOf(error);
  if (code === undefined) return undefined;
  const declared = (error as { status?: unknown }).status;
  if (typeof declared === 'number') return { status: declared, code };
  return { status: error instanceof EngineMissingError ? HTTP_SERVICE_UNAVAILABLE : HTTP_BAD_REQUEST, code };
}

/** A verdict on the request that another engine would repeat (a refusal code of its own), not a failure of one tool: it is answered, never swallowed into "nothing converted". */
export function isTypedRefusal(error: unknown): boolean {
  const code = refusalCodeOf(error);
  return code !== undefined && code !== 'conversion_failed' && code !== 'engine_unavailable';
}

export class EngineUnavailableError extends EngineMissingError {
  public readonly engineName: string;
  public readonly reason: string;

  constructor(engineName: string, reason?: string) {
    const msg = reason ? `Engine '${engineName}' is unavailable: ${reason}` : `Engine '${engineName}' is unavailable`;
    super(msg);
    this.name = 'EngineUnavailableError';
    this.engineName = engineName;
    this.reason = reason || msg;
  }
}

/** What an API answers for a vanished output; the worker's file name stays in the server log. */
export const WORKER_OUTPUT_MISSING_DETAIL = 'The conversion output is no longer available';

/**
 * A conversion produced its output, but the persisted file is gone when the result is read (a swept scratch
 * directory, a deleted volume). It is a server fault: the job fails with 500, never with an empty artifact.
 * It is not an `EngineMissingError`, so the queue does not retry it on another worker; a retry would only
 * redo a conversion whose storage is failing. The message names the output, never its location on disk.
 */
export class WorkerOutputMissingError extends ConversionFailedError {
  readonly status = SERVER_FAULT_STATUS;

  constructor(outputName: string) {
    super(`The persisted conversion output "${outputName}" is no longer available`);
    this.name = 'WorkerOutputMissingError';
  }
}

/**
 * An engine returned bytes that are not of the format the job asked for (container bytes for a text target). It is a
 * server fault: the job fails with 500 and the message names the formats, never the bytes.
 */
export class InvalidConversionOutputError extends ConversionFailedError {
  readonly status = SERVER_FAULT_STATUS;

  constructor(source: string, target: string) {
    super(`The conversion of the .${source} file to .${target} produced bytes that are not a .${target} file.`);
    this.name = 'InvalidConversionOutputError';
  }
}

/** A stored artifact has a file extension the format registry does not know, so its MIME type cannot be named: a server fault. */
export class UnknownArtifactFormatError extends ConversionFailedError {
  readonly status = SERVER_FAULT_STATUS;

  constructor(artifactName: string) {
    super(`Artifact "${artifactName}" has no format registered, so its MIME type is unknown`);
    this.name = 'UnknownArtifactFormatError';
  }
}

/** `engineName` of a SandboxUnavailableError: the per-child confinement, not one native tool. */
export const SANDBOX_ENGINE_NAME = 'sandbox';

/**
 * STRICT_SANDBOX is on and this host cannot create the namespace sandbox a native child must run in (an
 * unprivileged `unshare` that a seccomp profile or a kernel setting denies). The conversion is refused before
 * any process starts: it never runs unsandboxed and never falls back to another engine. It is an
 * `EngineUnavailableError`, so routes answer 503 and a queue worker retries the job, which another worker
 * with a working sandbox can serve. The message is fixed text: no tool, path or argument.
 */
export class SandboxUnavailableError extends EngineUnavailableError {
  constructor(reason: string) {
    super(SANDBOX_ENGINE_NAME, reason);
    this.name = 'SandboxUnavailableError';
  }
}

/**
 * The bounded queue of the CPU worker pool is full. The caller can retry once running tasks finish, so the routes
 * answer 503 with `Retry-After`; it is an `EngineUnavailableError`, so a worker that hits it retries the job.
 */
export class CpuPoolOverloadedError extends EngineUnavailableError {
  readonly status = 503;

  constructor(queued: number, limit: number) {
    super('cpu-pool', `${queued} tasks are already queued (limit ${limit})`);
    this.name = 'CpuPoolOverloadedError';
  }
}

/** A task on the CPU worker pool ran past its time limit and its thread was terminated. */
export class CpuTaskTimeoutError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'timeout';
  readonly status = 422;

  constructor(kind: string, limitMs: number, message?: string) {
    super(message ?? `The ${kind} task exceeded its ${limitMs} ms time limit`);
    this.name = 'CpuTaskTimeoutError';
  }
}

/** HTTP status of a job that ran past its deadline: the server's wall-clock limit, not a fault in the request. */
export const JOB_TIMEOUT_STATUS = 504;

/**
 * A conversion job ran past its wall-clock deadline (`jobDeadlineMs`) and was stopped. The attempt's signal fires
 * with this error as its reason, sandboxed child processes are killed and the worker slot is freed. It is a typed
 * `ConversionFailedError`, so the queue does not retry it (another attempt would run into the same deadline) and
 * the job records `failedCode` "JobTimeoutError" and `failedStatus` 504; the synchronous routes answer 504 with the
 * problem type `job-timeout`.
 */
export class JobTimeoutError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'timeout';
  readonly status = JOB_TIMEOUT_STATUS;
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Job timed out after ${timeoutMs}ms`);
    this.name = 'JobTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The client of a synchronous conversion closed the connection before the answer was ready. The conversion is
 * aborted with this error as the signal's reason and no answer is delivered. The quota unit is refunded like for any
 * failed conversion (only successful conversions are charged); the request still counts toward the rate limit.
 */
export class RequestAbortedError extends Error {
  constructor(options?: ErrorOptions) {
    super('The client closed the connection before the conversion finished', options);
    this.name = 'RequestAbortedError';
  }
}

/** A task on the CPU worker pool was cancelled by its caller or by the pool's shutdown: a server fault, not a verdict on the input. */
export class CpuTaskAbortedError extends ConversionFailedError {
  readonly status = SERVER_FAULT_STATUS;

  constructor(kind: string) {
    super(`The ${kind} task was cancelled`);
    this.name = 'CpuTaskAbortedError';
  }
}

/**
 * Redis is configured for the job queue but did not answer, so a job cannot be stored or read. Routes
 * answer it with 503 and `Retry-After`; the in-memory queue is never a stand-in once Redis is configured.
 * It is an `EngineUnavailableError`, so a worker that hits it retries the job instead of failing it.
 */
export class QueueUnavailableError extends EngineUnavailableError {
  constructor(queueName: string, reason?: string) {
    super(`queue:${queueName}`, reason ?? 'Redis is configured but not reachable');
    this.name = 'QueueUnavailableError';
  }
}

/**
 * A persisted graph scheduler record is missing a field or holds a value of the wrong type. The
 * record is never repaired or defaulted: the graph fails. A retry reads the same record, so it is
 * not retryable; the status is a server fault (500), not a verdict on the caller's input.
 */
export class GraphStateCorruptError extends ConversionFailedError {
  readonly status = SERVER_FAULT_STATUS;
  constructor(message: string) {
    super(message);
    this.name = 'GraphStateCorruptError';
  }
}

/** An `export.url` node could not deliver an artifact to the destination URL. */
export class GraphExportError extends ConversionFailedError {
  constructor(message: string, readonly destinationStatus?: number) {
    super(message);
    this.name = 'GraphExportError';
  }
}

/**
 * An input asks for more work or memory than the engine allows: a stream that would decode past a
 * size limit, or a document that would produce more text blocks or character mappings than the caps.
 * The routes answer it with HTTP 413 through `status`, ahead of the generic 400 for a ConversionFailedError.
 */
export class PayloadLimitError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'input_over_limit';
  readonly status = 413;
  constructor(message: string) {
    super(message);
    this.name = 'PayloadLimitError';
  }
}

/**
 * A table past what a sheet of the target holds (its rows, its columns, the characters of a cell), or a workbook that cannot be
 * checked against those bounds. It is refused rather than cut, with the 413 of the other limits.
 */
export class SheetLimitError extends PayloadLimitError {
  constructor(message: string) {
    super(message);
    this.name = 'SheetLimitError';
  }
}

/** A compressed stream would decode past a per-stream or per-document byte limit. */
export class DecompressionLimitError extends PayloadLimitError {
  constructor(message: string) {
    super(message);
    this.name = 'DecompressionLimitError';
  }
}

/**
 * A document is encrypted, password protected or DRM protected, so its text cannot be read. The request was
 * understood and the file is intact; it is the content that is unavailable, so the routes answer HTTP 422
 * (through `status`) instead of the generic 400 for a malformed input.
 */
export class EncryptedOfficeDocumentError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'encrypted_input';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'EncryptedOfficeDocumentError';
  }
}

/**
 * A PDF is encrypted and the request carried no password, or a password that does not open it. Maps to HTTP 422 and,
 * like every typed conversion failure, is never retried by the queue.
 */
export class PdfPasswordRequiredError extends EncryptedOfficeDocumentError {
  override readonly refusalCode: ConversionRefusalCode = 'password_required';
  constructor(message: string) {
    super(message);
    this.name = 'PdfPasswordRequiredError';
  }
}

/**
 * The `passwords` of a merge node do not line up with its inputs (a different number of entries, or an artifact that
 * no input produced). Maps to HTTP 422, like the other errors about the passwords of a PDF.
 */
export class PdfPasswordListError extends EncryptedOfficeDocumentError {
  constructor(message: string) {
    super(message);
    this.name = 'PdfPasswordListError';
  }
}

/**
 * A PDF's permissions forbid the requested edit and the request did not carry the owner password that lifts them.
 * Maps to HTTP 422.
 */
export class PdfPermissionDeniedError extends EncryptedOfficeDocumentError {
  constructor(message: string) {
    super(message);
    this.name = 'PdfPermissionDeniedError';
  }
}

/** A compressed stream or a font container is malformed, truncated, or disagrees with the size it declares. Maps to HTTP 400. */
export class CorruptStreamError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CorruptStreamError';
  }
}

/**
 * The structure that describes a compound file is destroyed: its directory, mini FAT or mini stream chain runs out of the file or
 * the FAT, ends on a marker other than the end of chain, loops, shares a sector with the FAT or with another chain, the FAT sector
 * list or the DIFAT chain names a sector twice, the directory holds no entry or more than it may, the directory tree reaches an
 * entry twice, or a stream below the mini stream cutoff has no mini stream in the root entry. A stream cut short is the stream's
 * own damage (`CorruptStreamError`), and so are the limits on storages nested too deep and on the paths they spell out; this is
 * the file's table of contents, so no other reader finds the document either and the office suite is not asked to retry it, also
 * when a reader wraps the error as its `cause`. Maps to HTTP 400.
 */
export class CompoundFileStructureError extends CorruptStreamError {
  constructor(message: string) {
    super(message);
    this.name = 'CompoundFileStructureError';
  }
}

export class InvalidPageRangeError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'invalid_pages';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPageRangeError';
  }
}

export class ComplexScriptRequiresNativeEngineError extends EngineMissingError {
  constructor(
    message = 'Rendering complex scripts (CTL/RTL) requires the native LibreOffice engine'
  ) {
    super(message);
    this.name = 'ComplexScriptRequiresNativeEngineError';
  }
}

/**
 * Text of a script that needs shaping contains a character no installed font covers. The font set is part of the
 * request's environment and not a missing engine, so it answers HTTP 400 (through `status`) rather than 503.
 */
export class FontCoverageError extends ConversionFailedError {
  readonly status = 400;
  /** The first uncovered code point. */
  readonly codePoint: number;
  constructor(message: string, codePoint: number) {
    super(message);
    this.name = 'FontCoverageError';
    this.codePoint = codePoint;
  }
}

/** Text to shape is longer than the shaping limits allow (one paragraph, or all glyphs of one document). HTTP 413. */
export class ShapingLimitError extends PayloadLimitError {
  constructor(message: string) {
    super(message);
    this.name = 'ShapingLimitError';
  }
}

export class InvalidSheetIndexError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSheetIndexError';
  }
}

export class UnsupportedRawCompressionError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedRawCompressionError';
  }
}

/** Sensor data of a camera RAW file is malformed: impossible dimensions or a truncated sample buffer. */
export class InvalidRawSensorError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRawSensorError';
  }
}

/** The native RAW decoder rejected the file: corrupt, truncated or an unsupported camera format. */
export class RawDecodeError extends ConversionFailedError {
  /** Whether the decoder does not recognize the file as RAW at all (as opposed to failing mid-decode). */
  readonly unrecognized: boolean;
  constructor(message: string, unrecognized = false) {
    super(message);
    this.name = 'RawDecodeError';
    this.unrecognized = unrecognized;
  }
}

/** The in-process engine cannot decode this camera RAW sensor data; only the native RAW engine can. */
export class RawEngineRequiredError extends EngineMissingError {
  constructor(message: string) {
    super(message);
    this.name = 'RawEngineRequiredError';
  }
}

export class InvalidMediaOptionError extends UnsupportedOptionError {
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMediaOptionError';
  }
}

/** The input has no video stream, so a video target or an adaptive-bitrate package has nothing to encode. */
export class NoVideoStreamError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'NoVideoStreamError';
  }
}

/** The input declares more streams than one conversion maps; the limit bounds probing and mapping work. */
export class TooManyMediaStreamsError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'TooManyMediaStreamsError';
  }
}

/** ffprobe output that cannot be parsed or lacks a required field; the input is not described reliably. */
export class MediaProbeError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  constructor(message: string) {
    super(message);
    this.name = 'MediaProbeError';
  }
}

/**
 * A media input that is understood but that this worker cannot turn into the target: a MIDI file the synthesizer
 * rejects or renders past its limit, an audio or video stream no packet of which decodes. Another worker would refuse
 * the same file, so it is not an `EngineMissingError` and the queue does not retry it.
 */
export class UnprocessableMediaInputError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'unsupported_input';
  constructor(message: string) {
    super(message);
    this.name = 'UnprocessableMediaInputError';
  }
}

/**
 * An audio file with a header and no samples (a WAV whose data chunk is empty), converted to a target whose files an encoder
 * cannot write without a frame: ADTS is a run of frames (zero frames are zero bytes), and an empty `.m4a`, `.mp3`, `.opus` or
 * `.ogg` is a few bytes of container no reader opens. The file is intact and the request understood, so the routes answer
 * 422 (through `status`); another worker would refuse it too.
 */
export class EmptyAudioInputError extends UnprocessableMediaInputError {
  override readonly refusalCode: ConversionRefusalCode = 'empty_file';
  readonly status = 422;
  constructor(target: string) {
    super(`The audio file holds no audio samples, so there is nothing to write as a .${target} file that a player or reader can open.`);
    this.name = 'EmptyAudioInputError';
  }
}

/**
 * A media upload that is a playlist or a reference list (an HLS playlist, a concat list, a DASH manifest), or a format with no
 * demuxer a conversion may use. FFmpeg would open the files and URLs such an input names, so it is refused before any engine
 * reads it, with 422 (through `status`); another worker would refuse it too.
 */
export class RefusedMediaInputError extends UnprocessableMediaInputError {
  readonly status = 422;
  /** What the input was taken for: a reference format (`hls`, `concat`) or the declared format that has no demuxer. */
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.name = 'RefusedMediaInputError';
    this.kind = kind;
  }
}

/**
 * A subtitle upload that is not a readable file of the format it is named after: bytes that are not text, text that does not
 * have the structure of its format (a MicroDVD file named `.srt`, a VobSub `.sub`), a file with no cue, or one over the size
 * a subtitle file has. The file is intact and the request understood, so the routes answer 422 (through `status`); another
 * worker would refuse it too.
 */
export class InvalidSubtitleInputError extends UnprocessableMediaInputError {
  override readonly refusalCode: ConversionRefusalCode = 'malformed_input';
  readonly status = 422;
  /** Why the file was refused: `not-text`, `wrong-structure`, `no-cues` or `too-large`. */
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = 'InvalidSubtitleInputError';
    this.reason = reason;
  }
}

/**
 * A stream whose codec, or a coding tool of it, the installed FFmpeg has no decoder for. Converting it anyway would write a
 * truncated or silent stream, so the conversion is refused and names the codec.
 */
export class UnsupportedMediaCodecError extends UnprocessableMediaInputError {
  /** Name of the codec or coding tool, for example `xHE-AAC (USAC)`. */
  readonly codec: string;
  constructor(codec: string, message: string) {
    super(message);
    this.name = 'UnsupportedMediaCodecError';
    this.codec = codec;
  }
}

export type ArchiveCollisionPolicy = 'rename' | 'error' | 'overwrite';

export interface ArchiveEntryMetadata {
  name: string;
  uncompressedSize: number;
  compressedSize?: number;
  isEncrypted: boolean;
  isDirectory: boolean;
  modifiedAt?: string;
  crc32?: string;
  /** Set for entries that are not plain files or directories. Links are reported, never resolved. */
  kind?: 'symlink' | 'hardlink' | 'special';
  /** The name is absolute, climbs out with `..`, or is otherwise invalid. `name` is kept verbatim. */
  unsafePath?: boolean;
  /** Another entry in the archive has the same path. */
  duplicate?: boolean;
}

export interface ArchiveInspectResponse {
  format: string;
  totalEntries: number;
  totalUncompressedBytes: number;
  totalCompressedBytes: number;
  isEncrypted: boolean;
  entries: ArchiveEntryMetadata[];
  /** False when extraction would refuse the archive: links, unsafe paths, special entries or duplicates. */
  extractable: boolean;
  /** One line per blocking category, with a count and the first offending entry; empty when extractable. */
  unextractableReasons: string[];
}

/** A multi-volume archive lacks a part: the volumes sent are intact, so every route answers 422 and a queued job fails once. */
export class MissingVolumeError extends ArchiveInputUnprocessableError {
  override readonly refusalCode: ConversionRefusalCode = 'missing_volume';
  constructor(missingVolume: string, message?: string) {
    super(message || `Missing archive volume part: "${missingVolume}".`);
    this.name = 'MissingVolumeError';
  }
}

export class ArchiveEntryCollisionError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'archive_entry_collision';
  readonly status = 422;
  readonly entryName: string;
  constructor(entryName: string, message?: string) {
    super(message || `Archive entry name collision detected for "${entryName}".`);
    this.name = 'ArchiveEntryCollisionError';
    this.entryName = entryName;
  }
}

/** The archive hides its entry names behind a password the request lacks or got wrong; the archive is intact, so the answer is 422. */
export class ArchiveEncryptedHeaderError extends ArchiveInputUnprocessableError {
  override readonly refusalCode: ConversionRefusalCode = 'encrypted_input';
  constructor(message?: string) {
    super(message || 'Archive header is encrypted and requires a password to inspect entries.');
    this.name = 'ArchiveEncryptedHeaderError';
  }
}

export type PdfWatermarkPosition =
  | 'tile'
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'center-left'
  | 'center'
  | 'center-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right';

export type PdfWatermarkLayer = 'over' | 'under';

export interface PdfWatermarkOptions {
  type?: 'text' | 'image';
  text?: string;
  fontSize?: number;
  fontColor?: string; // hex like '#ff0000' or rgb like 'rgb(1,0,0)'
  fontFamily?: string;
  image?: Buffer | string; // Buffer or Base64 string
  imageType?: 'png' | 'jpeg';
  opacity?: number; // 0.0 to 1.0 (default 0.3)
  rotation?: number; // degrees (default -45 for diagonal text or 0)
  position?: PdfWatermarkPosition; // default 'center'
  pages?: string; // page range string (WP-40 syntax), e.g. "1-3,5", default all pages
  layer?: PdfWatermarkLayer; // default 'over'
  scale?: number; // scale factor
}

export type { PdfPrintPermission, PdfModifyPermission, PdfProtectPermissions, PdfProtectOptions, PdfSignSubFilter, PdfSignDigestAlgorithm, PdfSignVisibleOptions, PdfSignOptions, PdfRedactRegion, PdfRedactPreset, PdfRedactMode, PdfRedactOptions } from './pdf-postprocess-types';

/**
 * How `pdf.split-pages` cuts a document; the parts come back as one ZIP. At most one of `ranges` and `everyNPages` is
 * given; with neither, every page is a file of its own.
 */
export interface PdfSplitOptions {
  /** One part per comma-separated range, in the order written: `1-3,4-6,7-`. */
  ranges?: string;
  /** One part per this many pages (the last part holds the remainder). */
  everyNPages?: number;
}

export type PdfRotationDegrees = 90 | 180 | 270;

export interface PdfRotation {
  /** Clockwise, added to the rotation the page already has. */
  rotation: PdfRotationDegrees;
  /** Pages to turn (`1-3,5`, `2-`); every page when omitted. */
  pages?: string;
}

/** Either one `rotation` for `pages` (every page when omitted), or `rotations` with one entry per group of pages. */
export interface PdfRotateOptions {
  rotation?: PdfRotationDegrees;
  pages?: string;
  rotations?: PdfRotation[];
}

export interface PdfReorderOptions {
  /** The pages to put first, in the new order (`3,1,2` or `4-6,1-3`); a full order lists every page once. Pages not listed follow in their original order. */
  order: string;
}

/** `web` 150 dpi and balanced JPEG, `print` 300 dpi, `archive` lossless, `max` 72 dpi and strong JPEG. */
export type PdfOptimizeProfile = 'web' | 'print' | 'archive' | 'max';

export interface PdfOptimizeOptions {
  profile?: PdfOptimizeProfile;
  /** Flatten interactive digital signature fields (/FT /Sig) into static page content during PDF optimization. */
  flatten_signatures?: boolean;
  /** CamelCase alias for `flatten_signatures`. */
  flattenSignatures?: boolean;
}

export type PdfAConformance = 'pdfa-1b' | 'pdfa-2b' | 'pdfa-3b';

export interface PdfAOptions {
  conformance?: PdfAConformance;
  recalculate?: boolean;
}

export interface PdfAConversionResult {
  buffer: Buffer;
  pdfaValidated: boolean;
  conformanceLevel: string;
}

/**
 * A text watermark the request cannot get: a font family that is not installed or has no glyph for the text, a
 * text over the length cap, or a line break. The request is wrong, so it is a client error (400), not a missing
 * engine (503) and not a post-processing failure of a good document (422).
 */
export class WatermarkFontError extends ConversionFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'WatermarkFontError';
  }
}

/**
 * A PDF step (PDF/A, page operations, watermark, protection, compression) that the document made fail. A verdict on the document, as the
 * errors of its parent are: 422, its own refusal code, and no retry in the queue.
 */
export class PdfPostprocessError extends ConversionFailedError {
  override readonly refusalCode: ConversionRefusalCode = 'pdf_postprocess_failed';
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'PdfPostprocessError';
  }
}

/**
 * veraPDF validated a PDF/A output and it failed. `failedRules` lists the rule IDs
 * (`<clause>-<test number>`, for example `6.2.11.4.1-1`) in the order veraPDF reports them.
 */
export class PdfAValidationError extends PdfPostprocessError {
  constructor(
    readonly profile: PdfAConformance,
    readonly failedRules: readonly string[]
  ) {
    const rules = failedRules.length > 0 ? ` Failed rules: ${failedRules.join(', ')}.` : '';
    super(`PDF/A validation failed: the output is not PDF/A compliant (${profile}).${rules}`);
    this.name = 'PdfAValidationError';
  }
}

