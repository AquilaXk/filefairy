/**
 * Cryptographic PDF digital signature engine (`pdf.sign`) using ISO 32000-1 sections 7.5.6 and 12.8
 * incremental updates and ETSI EN 319 142-1 (PAdES-BES) / PKCS#7 detached CMS signatures via
 * sandboxed OpenSSL CLI.
 *
 * Refusal Contract & Hard Bounds (fail-closed):
 * | Condition                                              | Refusal Type           | Limit / Rule                              |
 * | ------------------------------------------------------ | ---------------------- | ----------------------------------------- |
 * | Missing / invalid options or mutual exclusion breach   | UnsupportedOptionError | p12Base64 XOR (certificatePem+privateKey) |
 * | p12Base64 decoded size exceeded or invalid base64      | UnsupportedOptionError | max 262,144 bytes (256 KiB)               |
 * | certificatePem / privateKeyPem size or cert count cap  | UnsupportedOptionError | 128 KiB / <= 16 certs; 64 KiB key         |
 * | passphrase / metadata / visible text bounds or ctrl    | UnsupportedOptionError | max 256 chars; no CR/LF/NUL in headers    |
 * | subFilter or digestAlgorithm not in allowlist          | UnsupportedOptionError | adbe.pkcs7.detached | ETSI.CAdES.detached |
 * | visible rect invalid or page outside document count    | UnsupportedOptionError | finite x,y >= 0; w,h > 0; 1 <= page <= N  |
 * | openssl binary unavailable on host                     | EngineUnavailableError | launchSandboxedBinary 15s, 256 MB, netoff |
 * | Bad passphrase, corrupt PKCS#12/PEM, mismatch, expired | PdfPostprocessError    | X.509 check + OpenSSL non-zero exit       |
 * | DER CMS output exceeds reserved /Contents slot         | PdfPostprocessError    | max 16,384 bytes (32,768 hex chars)       |
 * | Input encrypted without valid password / permissions   | PdfPasswordRequired/Postprocess | openPdfForEditing('sign')         |
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, type PDFObject } from 'pdf-lib';
import { isPlainRecord } from '../../type-guards';
import {
  EngineUnavailableError,
  PdfPostprocessError,
  UnsupportedOptionError,
  type PdfSignDigestAlgorithm,
  type PdfSignOptions,
  type PdfSignSubFilter,
} from '../../types';
import {
  SandboxedBufferLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  rethrowSandboxUnavailable,
} from '../../security/process-sandbox';
import { launchSandboxedBinary } from '../../security/sandbox-launcher';
import { cleanupWorkerSandboxDir, createWorkerSandboxDir } from '../../../worker/sandbox';
import { loadPdfDocument, openPdfForEditing, type PdfAccess } from '../pdf-access';
import { InflateBudget } from '../bounded-inflate';
import { PdfDocument, PdfStructureError } from '../pdf-document';
import { withIncrementalUpdate, type PdfObjectDefinition } from '../pdf-incremental-update';
import { parsePdfColor, type ParsedPdfColor } from './color';
import { resolveBinaryPath } from './utils';

const OPENSSL_CANDIDATES = [
  '/opt/homebrew/bin/openssl',
  '/usr/local/opt/openssl@3/bin/openssl',
  '/usr/local/bin/openssl',
  '/usr/bin/openssl',
];

export const MAX_P12_DECODED_BYTES = 262_144;
export const MAX_CERTIFICATE_PEM_BYTES = 131_072;
export const MAX_CERTIFICATE_COUNT = 16;
export const MAX_PRIVATE_KEY_PEM_BYTES = 65_536;
export const MAX_PASSPHRASE_CHARS = 256;
export const MAX_SIGN_METADATA_CHARS = 256;
export const MAX_VISIBLE_TEXT_CHARS = 256;
export const MIN_VISIBLE_FONT_SIZE = 4;
export const MAX_VISIBLE_FONT_SIZE = 72;
export const MAX_COORDINATE_VALUE = 100_000;
export const SIGNATURE_RESERVE_BYTES = 16_384;
export const MAX_BYTE_RANGE_FILE_BYTES = 9_999_999_999;

const OPENSSL_TIMEOUT_MS = 15_000;
const OPENSSL_MEMORY_LIMIT_MB = 256;
const OPENSSL_MAX_BUFFER_BYTES = 1024 * 1024;
const OPENSSL_MAX_OUTPUT_FILE_BYTES = 2 * 1024 * 1024;

const BYTE_RANGE_PLACEHOLDER = '[0 0000000000 0000000000 0000000000]';
const CONTENTS_MARKER = `<${'0'.repeat(SIGNATURE_RESERVE_BYTES * 2)}>`;
const MAX_ACROFORM_FIELD_SCAN = 10_000;

const ALLOWED_SUBFILTERS: ReadonlySet<PdfSignSubFilter> = new Set(['adbe.pkcs7.detached', 'ETSI.CAdES.detached']);
const ALLOWED_DIGESTS: ReadonlySet<PdfSignDigestAlgorithm> = new Set(['sha256', 'sha384', 'sha512']);
const BASE64_CLEAN_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64_WHITESPACE = /\s+/g;
const HEADER_CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const PASSPHRASE_UNSAFE_CHARS = /[\r\n\0]/;
const VISIBLE_UNSAFE_CHARS = /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/;
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]*?-----END CERTIFICATE-----/g;
const PEM_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\r\n]+[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/;

const DEFAULT_BORDER_COLOR: ParsedPdfColor = { r: 0.28, g: 0.33, b: 0.41, byteR: 71, byteG: 85, byteB: 105 };
const DEFAULT_BG_COLOR: ParsedPdfColor = { r: 0.97, g: 0.98, b: 0.99, byteR: 248, byteG: 250, byteB: 252 };

export interface PdfSignRun {
  signal?: AbortSignal;
}

interface ValidatedVisibleOptions {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  fontSize: number;
  borderColor: ParsedPdfColor;
  backgroundColor: ParsedPdfColor;
}

export interface ValidatedPdfSignOptions {
  credential:
    | { kind: 'p12'; p12Bytes: Buffer; passphrase?: string }
    | { kind: 'pem'; certBlocks: string[]; privateKeyPem: string; passphrase?: string };
  subFilter: PdfSignSubFilter;
  digestAlgorithm: PdfSignDigestAlgorithm;
  reason?: string;
  location?: string;
  contactInfo?: string;
  name?: string;
  visible?: ValidatedVisibleOptions;
}

const ALLOWED_SIGN_KEYS = new Set([
  'p12Base64',
  'certificatePem',
  'privateKeyPem',
  'passphrase',
  'subFilter',
  'digestAlgorithm',
  'reason',
  'location',
  'contactInfo',
  'name',
  'visible',
]);

const ALLOWED_VISIBLE_KEYS = new Set([
  'page',
  'x',
  'y',
  'width',
  'height',
  'text',
  'fontSize',
  'borderColor',
  'backgroundColor',
]);

/** Resolves the OpenSSL CLI path from `OPENSSL_PATH` or standard OS locations. */
export function getOpensslBinaryPath(): string | null {
  return resolveBinaryPath('OPENSSL_PATH', OPENSSL_CANDIDATES, 'openssl');
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, scope: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new UnsupportedOptionError(`Unsupported property "${key}" in ${scope}.`);
    }
  }
}

function validateBoundedHeaderString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new UnsupportedOptionError(`Option "${field}" must be a string.`);
  }
  if (value.length > MAX_SIGN_METADATA_CHARS) {
    throw new UnsupportedOptionError(`Option "${field}" exceeds ${MAX_SIGN_METADATA_CHARS} characters.`);
  }
  if (HEADER_CONTROL_CHARS.test(value)) {
    throw new UnsupportedOptionError(`Option "${field}" contains unsupported control characters.`);
  }
  return value;
}

function validateBase64P12(raw: unknown): Buffer {
  if (typeof raw !== 'string') {
    throw new UnsupportedOptionError('Option "p12Base64" must be a base64 string.');
  }
  const compact = raw.replace(BASE64_WHITESPACE, '');
  if (compact.length === 0 || !BASE64_CLEAN_PATTERN.test(compact)) {
    throw new UnsupportedOptionError('Option "p12Base64" is not valid base64.');
  }
  const maxEncodedChars = Math.ceil(MAX_P12_DECODED_BYTES / 3) * 4;
  if (compact.length > maxEncodedChars) {
    throw new UnsupportedOptionError(`Option "p12Base64" exceeds ${MAX_P12_DECODED_BYTES} decoded bytes.`);
  }
  const decoded = Buffer.from(compact, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_P12_DECODED_BYTES) {
    throw new UnsupportedOptionError(`Option "p12Base64" exceeds ${MAX_P12_DECODED_BYTES} decoded bytes.`);
  }
  return decoded;
}

function validatePemCredential(certRaw: unknown, keyRaw: unknown): { certBlocks: string[]; privateKeyPem: string } {
  if (typeof certRaw !== 'string' || certRaw.includes('\0')) {
    throw new UnsupportedOptionError('Option "certificatePem" must be a PEM string.');
  }
  if (Buffer.byteLength(certRaw, 'utf8') > MAX_CERTIFICATE_PEM_BYTES) {
    throw new UnsupportedOptionError(`Option "certificatePem" exceeds ${MAX_CERTIFICATE_PEM_BYTES} bytes.`);
  }
  const certBlocks = certRaw.match(PEM_CERT_BLOCK) ?? [];
  if (certBlocks.length === 0 || certBlocks.length > MAX_CERTIFICATE_COUNT) {
    throw new UnsupportedOptionError(
      `Option "certificatePem" must contain between 1 and ${MAX_CERTIFICATE_COUNT} PEM certificate blocks.`
    );
  }
  if (typeof keyRaw !== 'string' || keyRaw.includes('\0')) {
    throw new UnsupportedOptionError('Option "privateKeyPem" must be a PEM string.');
  }
  if (Buffer.byteLength(keyRaw, 'utf8') > MAX_PRIVATE_KEY_PEM_BYTES) {
    throw new UnsupportedOptionError(`Option "privateKeyPem" exceeds ${MAX_PRIVATE_KEY_PEM_BYTES} bytes.`);
  }
  if (!PEM_KEY_BLOCK.test(keyRaw)) {
    throw new UnsupportedOptionError('Option "privateKeyPem" does not contain a valid PEM private key block.');
  }
  return { certBlocks, privateKeyPem: keyRaw };
}

function validateVisibleCoord(value: unknown, field: string, fallback: number, positiveOnly: boolean): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new UnsupportedOptionError(`Option "visible.${field}" must be a finite number.`);
  }
  if (positiveOnly && value <= 0) {
    throw new UnsupportedOptionError(`Option "visible.${field}" must be greater than 0.`);
  }
  if (!positiveOnly && value < 0) {
    throw new UnsupportedOptionError(`Option "visible.${field}" must be non-negative.`);
  }
  if (value > MAX_COORDINATE_VALUE) {
    throw new UnsupportedOptionError(`Option "visible.${field}" exceeds ${MAX_COORDINATE_VALUE}.`);
  }
  return value;
}

function validateVisibleOptions(raw: unknown): ValidatedVisibleOptions | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new UnsupportedOptionError('Option "visible" must be an object.');
  }
  assertAllowedKeys(raw, ALLOWED_VISIBLE_KEYS, 'pdf.sign visible options');
  const page = raw.page === undefined ? 1 : raw.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_COORDINATE_VALUE) {
    throw new UnsupportedOptionError('Option "visible.page" must be a positive integer.');
  }
  const x = validateVisibleCoord(raw.x, 'x', 36, false);
  const y = validateVisibleCoord(raw.y, 'y', 36, false);
  const width = validateVisibleCoord(raw.width, 'width', 180, true);
  const height = validateVisibleCoord(raw.height, 'height', 60, true);

  let text: string | undefined;
  if (raw.text !== undefined) {
    if (typeof raw.text !== 'string') {
      throw new UnsupportedOptionError('Option "visible.text" must be a string.');
    }
    if (raw.text.length > MAX_VISIBLE_TEXT_CHARS) {
      throw new UnsupportedOptionError(`Option "visible.text" exceeds ${MAX_VISIBLE_TEXT_CHARS} characters.`);
    }
    if (VISIBLE_UNSAFE_CHARS.test(raw.text)) {
      throw new UnsupportedOptionError('Option "visible.text" contains unsupported control characters.');
    }
    text = raw.text;
  }

  let fontSize = 9;
  if (raw.fontSize !== undefined) {
    if (typeof raw.fontSize !== 'number' || !Number.isFinite(raw.fontSize) || raw.fontSize < MIN_VISIBLE_FONT_SIZE || raw.fontSize > MAX_VISIBLE_FONT_SIZE) {
      throw new UnsupportedOptionError(
        `Option "visible.fontSize" must be between ${MIN_VISIBLE_FONT_SIZE} and ${MAX_VISIBLE_FONT_SIZE}.`
      );
    }
    fontSize = raw.fontSize;
  }

  const borderColor = raw.borderColor === undefined
    ? DEFAULT_BORDER_COLOR
    : parseBorderOrBgColor(raw.borderColor, 'visible.borderColor');
  const backgroundColor = raw.backgroundColor === undefined
    ? DEFAULT_BG_COLOR
    : parseBorderOrBgColor(raw.backgroundColor, 'visible.backgroundColor');

  return { page, x, y, width, height, text, fontSize, borderColor, backgroundColor };
}

function parseBorderOrBgColor(value: unknown, field: string): ParsedPdfColor {
  if (typeof value !== 'string') {
    throw new UnsupportedOptionError(`Option "${field}" must be a color string.`);
  }
  return parsePdfColor(value, field);
}

/** Validates and normalizes `PdfSignOptions`, failing closed on malformed or unsafe settings. */
export function validatePdfSignOptions(options: unknown): ValidatedPdfSignOptions {
  if (!isPlainRecord(options)) {
    throw new UnsupportedOptionError('PDF signing options must be an object.');
  }
  assertAllowedKeys(options, ALLOWED_SIGN_KEYS, 'pdf.sign options');

  const hasP12 = options.p12Base64 !== undefined;
  const hasCert = options.certificatePem !== undefined;
  const hasKey = options.privateKeyPem !== undefined;
  if (hasP12 && (hasCert || hasKey)) {
    throw new UnsupportedOptionError('Provide either "p12Base64" or both "certificatePem" and "privateKeyPem", not both.');
  }
  if (!hasP12 && !(hasCert && hasKey)) {
    throw new UnsupportedOptionError('Signing requires either "p12Base64" or both "certificatePem" and "privateKeyPem".');
  }

  let passphrase: string | undefined;
  if (options.passphrase !== undefined) {
    if (typeof options.passphrase !== 'string') {
      throw new UnsupportedOptionError('Option "passphrase" must be a string.');
    }
    if (options.passphrase.length > MAX_PASSPHRASE_CHARS) {
      throw new UnsupportedOptionError(`Option "passphrase" exceeds ${MAX_PASSPHRASE_CHARS} characters.`);
    }
    if (PASSPHRASE_UNSAFE_CHARS.test(options.passphrase)) {
      throw new UnsupportedOptionError('Option "passphrase" contains unsupported line breaks or NUL bytes.');
    }
    passphrase = options.passphrase;
  }

  const credential: ValidatedPdfSignOptions['credential'] = hasP12
    ? { kind: 'p12', p12Bytes: validateBase64P12(options.p12Base64), passphrase }
    : { kind: 'pem', ...validatePemCredential(options.certificatePem, options.privateKeyPem), passphrase };

  const subFilterRaw = options.subFilter ?? 'adbe.pkcs7.detached';
  if (typeof subFilterRaw !== 'string' || !ALLOWED_SUBFILTERS.has(subFilterRaw as PdfSignSubFilter)) {
    throw new UnsupportedOptionError(`Unsupported subFilter "${String(subFilterRaw)}".`);
  }

  const digestRaw = options.digestAlgorithm ?? 'sha256';
  if (typeof digestRaw !== 'string' || !ALLOWED_DIGESTS.has(digestRaw as PdfSignDigestAlgorithm)) {
    throw new UnsupportedOptionError(`Unsupported digestAlgorithm "${String(digestRaw)}".`);
  }

  return {
    credential,
    subFilter: subFilterRaw as PdfSignSubFilter,
    digestAlgorithm: digestRaw as PdfSignDigestAlgorithm,
    reason: validateBoundedHeaderString(options.reason, 'reason'),
    location: validateBoundedHeaderString(options.location, 'location'),
    contactInfo: validateBoundedHeaderString(options.contactInfo, 'contactInfo'),
    name: validateBoundedHeaderString(options.name, 'name'),
    visible: validateVisibleOptions(options.visible),
  };
}

function extractPemCertBlocks(pemText: string): string[] {
  const blocks = pemText.match(PEM_CERT_BLOCK) ?? [];
  if (blocks.length > MAX_CERTIFICATE_COUNT) {
    throw new PdfPostprocessError(`PDF signing failed: certificate chain exceeds ${MAX_CERTIFICATE_COUNT} certificates.`);
  }
  return blocks;
}

function selectLeafAndVerify(
  certBlocks: readonly string[],
  privateKey: crypto.KeyObject
): { leafPem: string; extraPems: string[]; subjectCn?: string } {
  const leafIndex = certBlocks.findIndex((block) => {
    try {
      const cert = new crypto.X509Certificate(block);
      return cert.checkPrivateKey(privateKey);
    } catch {
      return false;
    }
  });
  if (leafIndex < 0) {
    throw new PdfPostprocessError('PDF signing failed: signing certificate does not match the private key.');
  }

  const leafPem = certBlocks[leafIndex];
  const cert = new crypto.X509Certificate(leafPem);
  const nowMs = Date.now();
  const fromMs = Date.parse(cert.validFrom);
  const toMs = Date.parse(cert.validTo);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || nowMs < fromMs || nowMs > toMs) {
    throw new PdfPostprocessError('PDF signing failed: signing certificate is expired or not yet valid.');
  }

  const cnMatch = /^CN=(.+)$/m.exec(cert.subject);
  const extraPems = certBlocks.filter((_, index) => index !== leafIndex);
  return { leafPem, extraPems, subjectCn: cnMatch?.[1]?.trim() };
}

function writeSecretFile(filePath: string, data: Buffer | string): void {
  fs.writeFileSync(filePath, data, { mode: 0o600 });
}

function mapOpensslError(err: unknown, signal?: AbortSignal): never {
  rethrowSandboxUnavailable(err);
  if (signal?.aborted) throw signal.reason ?? err;
  if (err instanceof SandboxedTimeoutError) {
    throw new PdfPostprocessError('PDF signing failed: OpenSSL timed out.');
  }
  if (err instanceof SandboxedBufferLimitError) {
    throw new PdfPostprocessError('PDF signing failed: OpenSSL exceeded its output buffer limit.');
  }
  if (err instanceof SandboxedProcessError) {
    const lower = err.stderr.toLowerCase();
    if (
      lower.includes('mac verify failure') ||
      lower.includes('bad decrypt') ||
      lower.includes('wrong password') ||
      lower.includes('invalid password')
    ) {
      throw new PdfPostprocessError('PDF signing failed: invalid certificate passphrase or corrupted credentials.');
    }
    if (lower.includes('pkcs12') || lower.includes('unable to load') || lower.includes('expecting:') || lower.includes('error')) {
      throw new PdfPostprocessError('PDF signing failed: malformed certificate, key, or PKCS#12 container.');
    }
    throw new PdfPostprocessError(`PDF signing failed: OpenSSL exited with status ${err.exitCode}.`);
  }
  throw err instanceof Error ? err : new PdfPostprocessError('PDF signing failed.');
}

async function runOpenssl(opensslBin: string, args: string[], sandboxDir: string, signal?: AbortSignal): Promise<void> {
  try {
    await launchSandboxedBinary(opensslBin, args, {
      cwd: sandboxDir,
      workDir: sandboxDir,
      readDirs: [sandboxDir],
      writeDirs: [sandboxDir],
      timeoutMs: OPENSSL_TIMEOUT_MS,
      maxBuffer: OPENSSL_MAX_BUFFER_BYTES,
      maxFileSize: OPENSSL_MAX_OUTPUT_FILE_BYTES,
      memoryLimitMb: OPENSSL_MEMORY_LIMIT_MB,
      networkIsolated: true,
      expectedOutputBytes: 0,
      autoStart: false,
      signal,
    });
  } catch (err) {
    mapOpensslError(err, signal);
  }
}

interface PreparedSigningMaterial {
  leafPath: string;
  keyPath: string;
  passPath: string;
  chainPath?: string;
  subjectCn?: string;
}

async function prepareSigningMaterial(
  opensslBin: string,
  sandboxDir: string,
  credential: ValidatedPdfSignOptions['credential'],
  signal?: AbortSignal
): Promise<PreparedSigningMaterial> {
  const passPath = path.join(sandboxDir, 'pass.txt');
  writeSecretFile(passPath, `${credential.passphrase ?? ''}\n`);
  const leafPath = path.join(sandboxDir, 'leaf.pem');
  const chainPath = path.join(sandboxDir, 'chain.pem');

  if (credential.kind === 'p12') {
    const p12Path = path.join(sandboxDir, 'cred.p12');
    const allCertsPath = path.join(sandboxDir, 'allcerts.pem');
    const keyPath = path.join(sandboxDir, 'p12key.pem');
    writeSecretFile(p12Path, credential.p12Bytes);

    await runOpenssl(
      opensslBin,
      ['pkcs12', '-in', p12Path, '-passin', `file:${passPath}`, '-nokeys', '-out', allCertsPath],
      sandboxDir,
      signal
    );
    await runOpenssl(
      opensslBin,
      ['pkcs12', '-in', p12Path, '-passin', `file:${passPath}`, '-nocerts', '-nodes', '-out', keyPath],
      sandboxDir,
      signal
    );

    let privateKey: crypto.KeyObject;
    let certBlocks: string[];
    try {
      privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
      certBlocks = extractPemCertBlocks(fs.readFileSync(allCertsPath, 'utf8'));
    } catch (err) {
      if (err instanceof PdfPostprocessError) throw err;
      throw new PdfPostprocessError('PDF signing failed: unreadable certificate or key inside PKCS#12 archive.');
    }

    const { leafPem, extraPems, subjectCn } = selectLeafAndVerify(certBlocks, privateKey);
    writeSecretFile(leafPath, `${leafPem}\n`);
    if (extraPems.length > 0) writeSecretFile(chainPath, `${extraPems.join('\n')}\n`);
    // P12 extracted key is unencrypted; pass empty passphrase file during CMS sign
    const emptyPassPath = path.join(sandboxDir, 'empty.txt');
    writeSecretFile(emptyPassPath, '\n');
    return {
      leafPath,
      keyPath,
      passPath: emptyPassPath,
      ...(extraPems.length > 0 ? { chainPath } : {}),
      subjectCn,
    };
  }

  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey({
      key: credential.privateKeyPem,
      ...(credential.passphrase !== undefined ? { passphrase: credential.passphrase } : {}),
    });
  } catch {
    throw new PdfPostprocessError('PDF signing failed: invalid private key PEM or passphrase.');
  }

  const { leafPem, extraPems, subjectCn } = selectLeafAndVerify(credential.certBlocks, privateKey);
  const keyPath = path.join(sandboxDir, 'priv.pem');
  writeSecretFile(keyPath, credential.privateKeyPem);
  writeSecretFile(leafPath, `${leafPem}\n`);
  if (extraPems.length > 0) writeSecretFile(chainPath, `${extraPems.join('\n')}\n`);
  return {
    leafPath,
    keyPath,
    passPath,
    ...(extraPems.length > 0 ? { chainPath } : {}),
    subjectCn,
  };
}

function serializePdfObject(obj: PDFObject): string {
  const buf = Buffer.alloc(obj.sizeInBytes());
  obj.copyBytesInto(buf, 0);
  return buf.toString('latin1');
}

function escapePdfLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function encodePdfTextString(value: string): string {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      const utf16 = Buffer.alloc(value.length * 2 + 2);
      utf16[0] = 0xfe;
      utf16[1] = 0xff;
      for (let j = 0; j < value.length; j++) {
        utf16.writeUInt16BE(value.charCodeAt(j), 2 + j * 2);
      }
      return `<${utf16.toString('hex').toUpperCase()}>`;
    }
  }
  return `(${escapePdfLiteral(value)})`;
}

function formatPdfDate(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}+00'00'`
  );
}

function nextSignatureFieldName(pdfDoc: Awaited<ReturnType<typeof loadPdfDocument>>, acroForm: PDFDict | undefined): string {
  const used = new Set<string>();
  if (acroForm) {
    const fields = pdfDoc.context.lookupMaybe(acroForm.get(PDFName.of('Fields')), PDFArray);
    if (fields) {
      const limit = Math.min(fields.size(), MAX_ACROFORM_FIELD_SCAN);
      for (let i = 0; i < limit; i++) {
        const dict = pdfDoc.context.lookupMaybe(fields.get(i), PDFDict);
        const nameObj = dict?.get(PDFName.of('T'));
        if (nameObj instanceof PDFString || nameObj instanceof PDFHexString) {
          used.add(nameObj.decodeText());
        } else if (nameObj) {
          used.add(nameObj.toString().replace(/^\(|\)$/g, ''));
        }
      }
    }
  }
  let idx = 1;
  while (used.has(`Signature${idx}`) && idx <= MAX_ACROFORM_FIELD_SCAN + 1) idx++;
  return `Signature${idx}`;
}

function buildAppearanceFormBody(visible: ValidatedVisibleOptions, fallbackLabel: string): string {
  const { width, height, fontSize, borderColor, backgroundColor } = visible;
  const label = (visible.text ?? fallbackLabel).replace(/\r\n?/g, '\n');
  const lines = label.split('\n').slice(0, 6);
  const ops: string[] = [
    'q',
    `${backgroundColor.r.toFixed(3)} ${backgroundColor.g.toFixed(3)} ${backgroundColor.b.toFixed(3)} rg`,
    `0 0 ${width} ${height} re f`,
    `${borderColor.r.toFixed(3)} ${borderColor.g.toFixed(3)} ${borderColor.b.toFixed(3)} RG`,
    '1 w',
    `0.5 0.5 ${Math.max(0.5, width - 1)} ${Math.max(0.5, height - 1)} re S`,
    'BT',
    `/F1 ${fontSize} Tf`,
    '0.08 0.09 0.11 rg',
  ];
  const lineHeight = fontSize * 1.25;
  let curY = Math.max(fontSize * 0.4, height - fontSize - 6);
  for (const rawLine of lines) {
    const safeAscii = [...rawLine]
      .map((ch) => (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0xff ? ch : '?'))
      .join('');
    ops.push(`1 0 0 1 6 ${curY.toFixed(2)} Tm (${escapePdfLiteral(safeAscii)}) Tj`);
    curY -= lineHeight;
    if (curY < 2) break;
  }
  ops.push('ET', 'Q');
  const streamText = ops.join('\n');
  return (
    `<< /Type /XObject /Subtype /Form /BBox [0 0 ${width} ${height}] /Matrix [1 0 0 1 0 0] ` +
    `/Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> >> >> ` +
    `/Length ${Buffer.byteLength(streamText, 'latin1')} >>\nstream\n${streamText}\nendstream`
  );
}

function buildSigObjectBody(opts: ValidatedPdfSignOptions): string {
  const sigLines = [
    '<<',
    '/Type /Sig',
    '/Filter /Adobe.PPKLite',
    `/SubFilter /${opts.subFilter}`,
    `/ByteRange ${BYTE_RANGE_PLACEHOLDER}`,
    `/Contents ${CONTENTS_MARKER}`,
    `/M (${formatPdfDate(new Date())})`,
  ];
  if (opts.reason !== undefined) sigLines.push(`/Reason ${encodePdfTextString(opts.reason)}`);
  if (opts.location !== undefined) sigLines.push(`/Location ${encodePdfTextString(opts.location)}`);
  if (opts.contactInfo !== undefined) sigLines.push(`/ContactInfo ${encodePdfTextString(opts.contactInfo)}`);
  if (opts.name !== undefined) sigLines.push(`/Name ${encodePdfTextString(opts.name)}`);
  sigLines.push('>>');
  return sigLines.join('\n');
}

function appendPageWidgetAnnotation(
  pdfDoc: Awaited<ReturnType<typeof loadPdfDocument>>,
  pdfPage: ReturnType<Awaited<ReturnType<typeof loadPdfDocument>>['getPages']>[number],
  widgetRef: PDFRef,
  objects: PdfObjectDefinition[]
): void {
  const rawAnnots = pdfPage.node.get(PDFName.of('Annots'));
  if (rawAnnots instanceof PDFRef) {
    const annotsArr = pdfDoc.context.lookupMaybe(rawAnnots, PDFArray) ?? pdfDoc.context.obj([]);
    annotsArr.push(widgetRef);
    objects.push({ num: rawAnnots.objectNumber, gen: rawAnnots.generationNumber, body: serializePdfObject(annotsArr) });
    return;
  }
  const annotsArr = rawAnnots instanceof PDFArray ? rawAnnots : pdfDoc.context.obj([]);
  annotsArr.push(widgetRef);
  pdfPage.node.set(PDFName.of('Annots'), annotsArr);
  objects.push({ num: pdfPage.ref.objectNumber, gen: pdfPage.ref.generationNumber, body: serializePdfObject(pdfPage.node) });
}

function appendCatalogAcroFormField(
  pdfDoc: Awaited<ReturnType<typeof loadPdfDocument>>,
  baseRoot: { num: number; gen: number },
  widgetRef: PDFRef,
  allocNextObj: () => number,
  objects: PdfObjectDefinition[]
): void {
  const catalog = pdfDoc.catalog;
  const rawAcroForm = catalog.get(PDFName.of('AcroForm'));
  const acroFormRef = rawAcroForm instanceof PDFRef ? rawAcroForm : undefined;
  const acroDict = (rawAcroForm ? pdfDoc.context.lookupMaybe(rawAcroForm, PDFDict) : undefined) ?? pdfDoc.context.obj({});
  const sigFlagsObj = pdfDoc.context.lookupMaybe(acroDict.get(PDFName.of('SigFlags')), PDFNumber);
  acroDict.set(PDFName.of('SigFlags'), PDFNumber.of((sigFlagsObj ? sigFlagsObj.asNumber() : 0) | 3));

  const rawFields = acroDict.get(PDFName.of('Fields'));
  if (rawFields instanceof PDFRef) {
    const fieldsArr = pdfDoc.context.lookupMaybe(rawFields, PDFArray) ?? pdfDoc.context.obj([]);
    fieldsArr.push(widgetRef);
    objects.push({ num: rawFields.objectNumber, gen: rawFields.generationNumber, body: serializePdfObject(fieldsArr) });
  } else {
    const fieldsArr = rawFields instanceof PDFArray ? rawFields : pdfDoc.context.obj([]);
    fieldsArr.push(widgetRef);
    acroDict.set(PDFName.of('Fields'), fieldsArr);
  }

  if (acroFormRef) {
    objects.push({ num: acroFormRef.objectNumber, gen: acroFormRef.generationNumber, body: serializePdfObject(acroDict) });
    return;
  }
  if (rawAcroForm instanceof PDFDict) {
    catalog.set(PDFName.of('AcroForm'), acroDict);
    objects.push({ num: baseRoot.num, gen: baseRoot.gen, body: serializePdfObject(catalog) });
    return;
  }
  const newAcroNum = allocNextObj();
  catalog.set(PDFName.of('AcroForm'), PDFRef.of(newAcroNum));
  objects.push({ num: newAcroNum, gen: 0, body: serializePdfObject(acroDict) });
  objects.push({ num: baseRoot.num, gen: baseRoot.gen, body: serializePdfObject(catalog) });
}

async function buildPreparedSignaturePdf(
  plain: Buffer,
  opts: ValidatedPdfSignOptions,
  subjectCn?: string
): Promise<Buffer> {
  const doc = new PdfDocument(plain, new InflateBudget(), true);
  const base = doc.updateBase();
  if (!base) {
    throw new PdfPostprocessError('PDF signing failed: document has no cross-reference base for incremental signing.');
  }

  let pdfDoc: Awaited<ReturnType<typeof loadPdfDocument>>;
  try {
    pdfDoc = await loadPdfDocument(plain);
  } catch (err) {
    if (err instanceof PdfPostprocessError) throw err;
    if (err instanceof PdfStructureError) throw new PdfPostprocessError(`PDF signing failed: ${err.message}`);
    throw err;
  }

  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    throw new PdfPostprocessError('PDF signing failed: document has no readable pages.');
  }
  if (opts.visible && opts.visible.page > pages.length) {
    throw new UnsupportedOptionError(
      `Option "visible.page" (${opts.visible.page}) exceeds the document page count (${pages.length}).`
    );
  }

  const pdfPage = pages[(opts.visible?.page ?? 1) - 1];
  if (!pdfPage) {
    throw new PdfPostprocessError('PDF signing failed: target signature page could not be loaded.');
  }

  let nextObj = base.nextObjectNumber;
  const objects: PdfObjectDefinition[] = [];
  const sigNum = nextObj++;
  const widgetNum = nextObj++;
  const widgetRef = PDFRef.of(widgetNum);

  let apEntry = '';
  if (opts.visible) {
    const apNum = nextObj++;
    const fallbackLabel = subjectCn ? `Digitally signed by ${subjectCn}` : 'Digitally signed';
    objects.push({ num: apNum, gen: 0, body: buildAppearanceFormBody(opts.visible, fallbackLabel) });
    apEntry = ` /AP << /N ${apNum} 0 R >>`;
  }

  objects.push({ num: sigNum, gen: 0, body: buildSigObjectBody(opts) });

  const rawAcroForm = pdfDoc.catalog.get(PDFName.of('AcroForm'));
  const existingAcroForm = rawAcroForm ? pdfDoc.context.lookupMaybe(rawAcroForm, PDFDict) : undefined;
  const fieldName = nextSignatureFieldName(pdfDoc, existingAcroForm);
  const rect = opts.visible
    ? `[${opts.visible.x} ${opts.visible.y} ${opts.visible.x + opts.visible.width} ${opts.visible.y + opts.visible.height}]`
    : '[0 0 0 0]';
  const pageRefStr = `${pdfPage.ref.objectNumber} ${pdfPage.ref.generationNumber} R`;
  objects.push({
    num: widgetNum,
    gen: 0,
    body: `<< /Type /Annot /Subtype /Widget /FT /Sig /F 132 /T ${encodePdfTextString(fieldName)} /P ${pageRefStr} /Rect ${rect} /V ${sigNum} 0 R${apEntry} >>`,
  });

  appendPageWidgetAnnotation(pdfDoc, pdfPage, widgetRef, objects);
  appendCatalogAcroFormField(pdfDoc, base.root, widgetRef, () => nextObj++, objects);
  return withIncrementalUpdate(plain, base, objects);
}

/**
 * Cryptographically signs `pdfBuffer` using a PKCS#12 container or PEM keypair and returns the
 * incrementally updated PDF bytes preserving any existing prior signatures.
 */
export async function signPdf(
  pdfBuffer: Buffer,
  options: PdfSignOptions,
  access?: PdfAccess,
  run?: PdfSignRun
): Promise<Buffer> {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  const validated = validatePdfSignOptions(options);
  const opensslBin = getOpensslBinaryPath();
  if (!opensslBin) {
    throw new EngineUnavailableError('openssl', 'openssl binary is not installed or not found on PATH.');
  }

  const plain = await openPdfForEditing(pdfBuffer, 'sign', access);
  const sandboxDir = createWorkerSandboxDir('ec-pdf-sign-');
  try {
    const material = await prepareSigningMaterial(opensslBin, sandboxDir, validated.credential, run?.signal);
    const prepared = await buildPreparedSignaturePdf(plain, validated, material.subjectCn);
    if (prepared.length > MAX_BYTE_RANGE_FILE_BYTES) {
      throw new PdfPostprocessError('PDF signing failed: signed document exceeds 10-digit ByteRange address limit.');
    }

    const revisionStart = plain.length;
    const brIndex = prepared.indexOf(BYTE_RANGE_PLACEHOLDER, revisionStart);
    const contentsStart = prepared.indexOf(CONTENTS_MARKER, revisionStart);
    if (brIndex < 0 || contentsStart < 0) {
      throw new PdfPostprocessError('PDF signing failed: internal ByteRange placeholder offset error.');
    }
    const contentsEnd = contentsStart + CONTENTS_MARKER.length;
    const byteRangeText = `[0 ${contentsStart} ${contentsEnd} ${prepared.length - contentsEnd}]`;
    if (byteRangeText.length > BYTE_RANGE_PLACEHOLDER.length) {
      throw new PdfPostprocessError('PDF signing failed: formatted ByteRange exceeded placeholder width.');
    }
    prepared.write(byteRangeText.padEnd(BYTE_RANGE_PLACEHOLDER.length, ' '), brIndex, 'latin1');

    const toSignPath = path.join(sandboxDir, 'tosign.bin');
    const sigOutPath = path.join(sandboxDir, 'sig.der');
    const toSignData = Buffer.concat([prepared.subarray(0, contentsStart), prepared.subarray(contentsEnd)]);
    writeSecretFile(toSignPath, toSignData);

    const cmsArgs = [
      'cms',
      '-sign',
      '-in',
      toSignPath,
      '-signer',
      material.leafPath,
      '-inkey',
      material.keyPath,
      '-passin',
      `file:${material.passPath}`,
      '-outform',
      'DER',
      '-binary',
      '-md',
      validated.digestAlgorithm,
      ...(material.chainPath ? ['-certfile', material.chainPath] : []),
      ...(validated.subFilter === 'ETSI.CAdES.detached' ? ['-cades'] : []),
      '-out',
      sigOutPath,
    ];
    await runOpenssl(opensslBin, cmsArgs, sandboxDir, run?.signal);

    const derSig = fs.readFileSync(sigOutPath);
    if (derSig.length === 0 || derSig.length > SIGNATURE_RESERVE_BYTES) {
      throw new PdfPostprocessError(
        `PDF signing failed: CMS signature (${derSig.length} bytes) exceeds reserved ${SIGNATURE_RESERVE_BYTES}-byte slot.`
      );
    }
    const hexSig = derSig.toString('hex').padEnd(SIGNATURE_RESERVE_BYTES * 2, '0');
    prepared.write(hexSig, contentsStart + 1, 'latin1');
    return prepared;
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}
