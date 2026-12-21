export type PdfPrintPermission = 'none' | 'low' | 'full';
export type PdfModifyPermission = 'none' | 'assembly' | 'annotate' | 'form' | 'all';

export interface PdfProtectPermissions {
  print?: PdfPrintPermission;
  modify?: PdfModifyPermission;
  extract?: boolean;
  annotate?: boolean;
}

export interface PdfProtectOptions {
  userPassword?: string;
  ownerPassword?: string;
  keyLength?: 128 | 256;
  permissions?: PdfProtectPermissions;
}

export type PdfSignSubFilter = 'adbe.pkcs7.detached' | 'ETSI.CAdES.detached';
export type PdfSignDigestAlgorithm = 'sha256' | 'sha384' | 'sha512';

export interface PdfSignVisibleOptions {
  /** 1-based page number where the visible signature widget is placed (default 1). */
  page?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  fontSize?: number;
  borderColor?: string;
  backgroundColor?: string;
}

export interface PdfSignOptions {
  /** Base64-encoded PKCS#12 (.p12/.pfx) container, mutually exclusive with PEM credentials. */
  p12Base64?: string;
  /** PEM certificate or certificate chain, paired with `privateKeyPem`. */
  certificatePem?: string;
  /** PEM private key, paired with `certificatePem`. */
  privateKeyPem?: string;
  /** Passphrase for PKCS#12 or encrypted PEM private key. */
  passphrase?: string;
  subFilter?: PdfSignSubFilter;
  digestAlgorithm?: PdfSignDigestAlgorithm;
  reason?: string;
  location?: string;
  contactInfo?: string;
  name?: string;
  visible?: PdfSignVisibleOptions;
}

export interface PdfRedactRegion {
  /** 1-based page number. */
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PdfRedactPreset = 'pii' | 'strict';
export type PdfRedactMode = 'auto' | 'stream' | 'rasterize';

export interface PdfRedactOptions {
  regions?: PdfRedactRegion[];
  patterns?: string[];
  caseSensitive?: boolean;
  preset?: PdfRedactPreset;
  /** Optional 1-based page range selector for `patterns` and `preset`. */
  pages?: string;
  color?: string;
  overlayText?: string;
  mode?: PdfRedactMode;
  stripMetadata?: boolean;
  dpi?: number;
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
  fontColor?: string;
  fontFamily?: string;
  image?: Buffer | string;
  imageType?: 'png' | 'jpeg';
  opacity?: number;
  rotation?: number;
  position?: PdfWatermarkPosition;
  pages?: string;
  layer?: PdfWatermarkLayer;
  scale?: number;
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
