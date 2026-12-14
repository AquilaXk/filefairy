import { redactText } from '../../security/redact';

export interface StorageAdapterMetadata {
  size: number;
  etag?: string;
  contentType?: string;
  lastModified?: Date;
}

export class StorageAdapterError extends Error {
  constructor(message: string, public readonly provider: string, public override readonly cause?: unknown) {
    super(message);
    this.name = 'StorageAdapterError';
  }
}

/**
 * The caller supplied a value the store cannot accept (a bad size, part number, expiry, content type
 * or metadata). It is the caller's mistake, so an API maps it to HTTP 400.
 */
export class StorageInputError extends StorageAdapterError {
  constructor(message: string, provider: string, cause?: unknown) {
    super(message, provider, cause);
    this.name = 'StorageInputError';
  }
}

export function assertValidMaxFiles(maxFiles: number, provider: string): void {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) {
    throw new StorageInputError(`Invalid maxFiles listing limit: ${typeof maxFiles === 'number' ? String(maxFiles) : typeof maxFiles}`, provider);
  }
}

export function assertValidUploadSize(size: number | undefined, provider: string): void {
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
    throw new StorageInputError(`Invalid upload size: ${typeof size === 'number' ? String(size) : typeof size}`, provider);
  }
}

export function assertCredentialsObject(credentials: unknown, provider: string): asserts credentials is Record<string, unknown> {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new StorageInputError(`Invalid ${provider} credentials payload`, provider);
  }
}

/** An object key the store cannot address safely (empty, or with "." / ".." path segments). */
export class StorageInvalidKeyError extends StorageInputError {
  constructor(message: string, provider: string, cause?: unknown) {
    super(message, provider, cause);
    this.name = 'StorageInvalidKeyError';
  }
}

/** A prefix or a directory holds more files than the import may take; nothing is imported from a listing that does not fit. */
export class StorageListingLimitError extends StorageInputError {
  constructor(public readonly maxObjects: number, provider: string) {
    super(`The listing holds more than ${maxObjects} files`, provider);
    this.name = 'StorageListingLimitError';
  }
}

/** A download passed the byte limit the caller set: the client was stopped and nothing of it is kept. */
export class StorageSizeLimitError extends StorageAdapterError {
  constructor(public readonly maxBytes: number, provider: string) {
    super(`The download passed ${maxBytes} bytes`, provider);
    this.name = 'StorageSizeLimitError';
  }
}

export class StorageNotFoundError extends StorageAdapterError {
  constructor(path: string, provider: string) {
    super(`Remote object not found: "${path}"`, provider);
    this.name = 'StorageNotFoundError';
  }
}

export class StorageAuthenticationError extends StorageAdapterError {
  constructor(message: string, provider: string) {
    super(`Storage authentication failed: ${message}`, provider);
    this.name = 'StorageAuthenticationError';
  }
}

/**
 * Providers whose adapter has no network client yet. Registration and every import/export
 * through them fail closed until a real client exists. Every provider currently has one.
 */
export const UNAVAILABLE_STORAGE_PROVIDERS: ReadonlySet<string> = new Set<string>();

/** The provider has no working network client yet; refusing beats writing to a local stand-in. */
export class StorageProviderUnavailableError extends StorageAdapterError {
  constructor(provider: string) {
    super(`Storage provider "${provider}" is not available for customer storage.`, provider);
    this.name = 'StorageProviderUnavailableError';
  }
}

export class StorageSsrfError extends StorageAdapterError {
  constructor(hostOrUrl: string, provider: string) {
    // The target may be a caller-supplied signed URL, so userinfo and query are masked in the message.
    super(`Blocked outbound connection to restricted host or IP: "${redactText(hostOrUrl)}"`, provider);
    this.name = 'StorageSsrfError';
  }
}

export interface StorageServiceErrorDetails {
  statusCode?: number;
  /** Provider error code, e.g. "SlowDown" or "InternalError". */
  code?: string;
  requestId?: string;
  retryable: boolean;
}

/** The remote storage service rejected or failed a request for a reason other than auth or a missing object. */
export class StorageServiceError extends StorageAdapterError {
  readonly statusCode?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryable: boolean;

  constructor(message: string, provider: string, details: StorageServiceErrorDetails, cause?: unknown) {
    super(message, provider, cause);
    this.name = 'StorageServiceError';
    this.statusCode = details.statusCode;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryable = details.retryable;
  }
}

/** The remote storage service did not answer within the request timeout. */
export class StorageTimeoutError extends StorageAdapterError {
  constructor(timeoutMs: number, provider: string) {
    super(`Storage request timed out after ${timeoutMs} ms`, provider);
    this.name = 'StorageTimeoutError';
  }
}

export interface IStorageAdapter {
  readonly providerName: string;

  /**
   * Streams content from remote storage. An adapter that stages the file before it can stream it (SFTP) stops at `maxBytes` and
   * throws `StorageSizeLimitError`; one that streams (S3) leaves the byte limit to the caller's stream.
   */
  downloadStream(remotePath: string, options?: { maxBytes?: number }): Promise<NodeJS.ReadableStream>;

  /**
   * Uploads stream to remote storage without full memory buffering.
   */
  uploadStream(
    remotePath: string,
    stream: NodeJS.ReadableStream | ReadableStream<Uint8Array>,
    options?: { contentType?: string; size?: number }
  ): Promise<StorageAdapterMetadata>;

  /**
   * Checks existence and gets metadata for a remote object.
   */
  head(remotePath: string): Promise<StorageAdapterMetadata | null>;

  /**
   * Deletes a remote object.
   */
  delete(remotePath: string): Promise<boolean>;
}
