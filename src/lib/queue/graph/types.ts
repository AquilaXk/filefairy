import type { UserTier } from '@/lib/auth/types';
import type { ConversionOptions, MediaPackagingOptions } from '@/lib/types';
import type {
  AzureBlobCredentials,
  GcsCredentials,
  S3Credentials,
  SftpCredentials,
  SwiftCredentials,
  WebDavCredentials,
} from '@/lib/storage/credentials-vault';

export type NodeId = string;

export type FailurePolicy = 'fail_fast' | 'continue';

export interface GraphNodeCommon {
  /** Optional node identifier echoed by normalized graphs. */
  id?: NodeId;
  /** Optional sanitized output filename override for this task. */
  filename?: string;
  /** Optional explicit source format override when input lacks or has a misleading extension. */
  inputFormat?: string;
  /** Ordering-only upstream dependencies (waited on before running without forwarding artifacts as inputs). */
  dependsOn?: NodeId | NodeId[];
  /** When true, a failure of this node skips only its data `input` descendants instead of failing the graph. */
  ignoreError?: boolean;
}

export interface ImportUploadNode extends GraphNodeCommon {
  op: 'import.upload';
  storageKey: string;
}

/**
 * `url` and `headers` are bearer secrets. Submitted as plaintext, they are replaced by `sealed`
 * before the node is stored or queued, and opened only by the worker that runs the node.
 */
export interface ImportUrlNode {
  op: 'import.url';
  url?: string;
  headers?: Record<string, string>;
  sealed?: string;
}

export interface ImportBase64Node extends GraphNodeCommon {
  op: 'import.base64';
  file: string;
}

export interface ImportRawNode extends GraphNodeCommon {
  op: 'import.raw';
  file: string;
}

/** The credentials a customer-storage node submits inline: those of a saved credential, without `type`, which the operation gives. */
export type InlineS3Credentials = Omit<S3Credentials, 'type'>;
export type InlineGcsCredentials = Omit<GcsCredentials, 'type'>;
export type InlineAzureBlobCredentials = Omit<AzureBlobCredentials, 'type'>;
export type InlineSftpCredentials = Omit<SftpCredentials, 'type'>;
export type InlineWebDavCredentials = Omit<WebDavCredentials, 'type'>;
export type InlineSwiftCredentials = Omit<SwiftCredentials, 'type'>;

/**
 * Where a customer-storage node gets its credentials: `credentialRef` names a saved credential of the graph's owner, or
 * `credentials` carries them inline. Inline credentials are bearer secrets: submitted as plaintext, they are replaced by `sealed`
 * before the node is stored or queued, and opened only by the worker that runs the node.
 */
interface CustomerStorageAuth<Inline> {
  credentialRef?: string;
  credentials?: Inline;
  sealed?: string;
}

/** Brings in one object (`key`) or the objects under a key prefix (`prefix`, at most `maxObjects`) of the customer's S3-compatible bucket. */
export interface ImportS3Node extends CustomerStorageAuth<InlineS3Credentials> {
  op: 'import.s3';
  key?: string;
  prefix?: string;
  maxObjects?: number;
}

/** Brings in one object (`key`) or the objects under a key prefix (`prefix`, at most `maxObjects`) of the customer's GCS bucket. */
export interface ImportGcsNode extends CustomerStorageAuth<InlineGcsCredentials> {
  op: 'import.gcs';
  key?: string;
  prefix?: string;
  maxObjects?: number;
}

/** Brings in one object (`key`) or the objects under a key prefix (`prefix`, at most `maxObjects`) of the customer's Azure Blob container. */
export interface ImportAzureBlobNode extends CustomerStorageAuth<InlineAzureBlobCredentials> {
  op: 'import.azure-blob';
  key?: string;
  prefix?: string;
  maxObjects?: number;
}

/** Brings in one file (`path`) or the files of a directory (`directory`, at most `maxObjects`) of the customer's SFTP server. */
export interface ImportSftpNode extends CustomerStorageAuth<InlineSftpCredentials> {
  op: 'import.sftp';
  path?: string;
  directory?: string;
  maxObjects?: number;
}

/** Brings in one file (`path`) or the files of a directory (`directory`, at most `maxObjects`) of the customer's WebDAV server. */
export interface ImportWebDavNode extends CustomerStorageAuth<InlineWebDavCredentials> {
  op: 'import.webdav';
  path?: string;
  directory?: string;
  maxObjects?: number;
}

/** Brings in one object (`key`) or the objects under a key prefix (`prefix`, at most `maxObjects`) of the customer's OpenStack Swift container. */
export interface ImportSwiftNode extends CustomerStorageAuth<InlineSwiftCredentials> {
  op: 'import.swift';
  key?: string;
  prefix?: string;
  maxObjects?: number;
}

/** Writes each input as `prefix` followed by its file name into the customer's bucket. */
export interface ExportS3Node extends CustomerStorageAuth<InlineS3Credentials> {
  op: 'export.s3';
  input: NodeId | NodeId[];
  prefix?: string;
}

/** Writes each input as `prefix` followed by its file name into the customer's GCS bucket. */
export interface ExportGcsNode extends CustomerStorageAuth<InlineGcsCredentials> {
  op: 'export.gcs';
  input: NodeId | NodeId[];
  prefix?: string;
}

/** Writes each input as `prefix` followed by its file name into the customer's Azure Blob container. */
export interface ExportAzureBlobNode extends CustomerStorageAuth<InlineAzureBlobCredentials> {
  op: 'export.azure-blob';
  input: NodeId | NodeId[];
  prefix?: string;
}

/** Writes each input into `directory` of the customer's SFTP server. */
export interface ExportSftpNode extends CustomerStorageAuth<InlineSftpCredentials> {
  op: 'export.sftp';
  input: NodeId | NodeId[];
  directory?: string;
}

/** Writes each input into `directory` of the customer's WebDAV server. */
export interface ExportWebDavNode extends CustomerStorageAuth<InlineWebDavCredentials> {
  op: 'export.webdav';
  input: NodeId | NodeId[];
  directory?: string;
}

/** Writes each input as `prefix` followed by its file name into the customer's OpenStack Swift container. */
export interface ExportSwiftNode extends CustomerStorageAuth<InlineSwiftCredentials> {
  op: 'export.swift';
  input: NodeId | NodeId[];
  prefix?: string;
}

/**
 * Draws a public web page as a PDF, a PNG or a JPEG (`options.capture`). Like `import.url` it takes no input, and its `url` is sealed
 * before the node is stored or queued: a page address can carry a token.
 */
export interface CaptureWebsiteNode {
  op: 'capture.website';
  url?: string;
  sealed?: string;
  targetFormat: 'pdf' | 'png' | 'jpg';
  options?: ConversionOptions;
}

export interface ConvertNode {
  op: 'convert';
  input: NodeId;
  targetFormat: string;
  options?: ConversionOptions;
}

export interface OcrNode {
  op: 'ocr';
  input: NodeId;
  options?: ConversionOptions & {
    language?: string;
    ocrMode?: 'skip-text' | 'skip_text' | 'force' | 'redo';
    ocrFormat?: 'pdf';
  };
}

export interface OptimizeNode {
  op: 'optimize';
  input: NodeId;
  options?: ConversionOptions;
}

export interface ArchiveCreateNode extends GraphNodeCommon {
  op: 'archive.create';
  input: NodeId[];
  targetFormat: 'zip' | '7z' | 'tar' | 'tar.gz' | 'tar.bz2';
  options?: ConversionOptions & {
    compressionLevel?: number;
    password?: string;
  };
}

export interface ArchiveExtractNode extends GraphNodeCommon {
  op: 'archive.extract';
  input: NodeId;
  entries?: string[];
}

export interface ExportUrlNode extends GraphNodeCommon {
  op: 'export.url';
  input: NodeId | NodeId[];
  /** Plaintext only on submission; see ImportUrlNode. */
  url?: string;
  method?: 'PUT' | 'POST';
  headers?: Record<string, string>;
  sealed?: string;
  /** When true and multiple artifacts are exported, bundle them into a single ZIP archive. */
  archiveMultipleFiles?: boolean;
}

export interface WatermarkNode {
  op: 'watermark';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

export interface PdfWatermarkNode {
  op: 'pdf.watermark';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

export interface PdfProtectNode {
  op: 'pdf.protect';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Removes the encryption and owner restrictions of PDFs (`options.password`, `options.confirmEditRights`). */
export interface PdfUnlockNode {
  op: 'pdf.unlock';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Cuts PDFs into parts, returned as one ZIP per input (`options.split`). */
export interface PdfSplitPagesNode {
  op: 'pdf.split-pages';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Keeps the pages of `options.pages`, in the order listed. */
export interface PdfExtractPagesNode {
  op: 'pdf.extract-pages';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Removes the pages of `options.pages`. */
export interface PdfDeletePagesNode {
  op: 'pdf.delete-pages';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Puts the pages of `options.reorder.order` first, in that order; the others follow. */
export interface PdfReorderPagesNode {
  op: 'pdf.reorder-pages';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Turns pages clockwise (`options.rotate`). */
export interface PdfRotatePagesNode {
  op: 'pdf.rotate-pages';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Cryptographically signs PDFs (`options.sign`, or flat signing fields). */
export interface PdfSignNode {
  op: 'pdf.sign';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

/** Permanently redacts sensitive content from PDFs (`options.redact`, or flat redaction fields). */
export interface PdfRedactNode {
  op: 'pdf.redact';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

export interface ThumbnailNode {
  op: 'thumbnail';
  input: NodeId;
  targetFormat?: 'jpg' | 'png' | 'webp';
  options?: ConversionOptions;
}

/** Adaptive-bitrate packaging (HLS or MPEG-DASH) of a video; the output is one ZIP with the manifest and segments. */
export interface MediaPackageNode {
  op: 'media.package';
  input: NodeId;
  targetFormat?: 'zip';
  options?: ConversionOptions & { packaging?: MediaPackagingOptions };
}

export interface MergeNode {
  op: 'merge';
  input: NodeId[];
  targetFormat: 'pdf' | 'txt';
  /** `passwords` (open password of each input, in order) and `confirmEditRights` for encrypted PDF inputs. */
  options?: ConversionOptions;
}

export interface MetadataNode {
  op: 'metadata';
  input: NodeId;
}

/** Writes `options.metadata.set` into each input (a JPEG, a PNG or a PDF) and keeps the rest of the file as it is. */
export interface MetadataWriteNode {
  op: 'metadata.write';
  input: NodeId | NodeId[];
  options?: ConversionOptions;
}

export interface ExportInternalNode extends GraphNodeCommon {
  op: 'export.internal';
  input: NodeId | NodeId[];
  /** When true, download links request inline Content-Disposition for safe media types. */
  inline?: boolean;
  /** When true and multiple artifacts are exported, bundle them into a single ZIP archive. */
  archiveMultipleFiles?: boolean;
}

export type GraphNode = GraphNodeCommon &
  (
    | ImportUploadNode
    | ImportUrlNode
    | ImportBase64Node
    | ImportRawNode
    | CaptureWebsiteNode
    | ImportS3Node
    | ImportGcsNode
    | ImportAzureBlobNode
    | ImportSftpNode
    | ImportWebDavNode
    | ImportSwiftNode
    | ConvertNode
    | OcrNode
    | OptimizeNode
    | ThumbnailNode
    | MediaPackageNode
    | MergeNode
    | MetadataNode
    | MetadataWriteNode
    | WatermarkNode
    | PdfWatermarkNode
    | PdfProtectNode
    | PdfUnlockNode
    | PdfSplitPagesNode
    | PdfExtractPagesNode
    | PdfDeletePagesNode
    | PdfReorderPagesNode
    | PdfRotatePagesNode
    | PdfSignNode
    | PdfRedactNode
    | ArchiveCreateNode
    | ArchiveExtractNode
    | ExportUrlNode
    | ExportS3Node
    | ExportGcsNode
    | ExportAzureBlobNode
    | ExportSftpNode
    | ExportWebDavNode
    | ExportSwiftNode
    | ExportInternalNode
  );

export interface JobGraph {
  nodes: Record<NodeId, GraphNode>;
  failurePolicy?: FailurePolicy;
}

export interface ValidateGraphOptions {
  userTier?: UserTier;
  sourceFormat?: string;
  sourceFilename?: string;
  maxNodes?: number;
}

export interface GraphValidationErrorDetail {
  path: string;
  message: string;
  code: string;
}

export interface GraphValidationResult {
  valid: boolean;
  errors: GraphValidationErrorDetail[];
  topologicalOrder?: NodeId[];
  depth?: number;
  inferredOutputFormats?: Record<NodeId, string>;
}
