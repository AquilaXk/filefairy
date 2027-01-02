/**
 * Bounded, fail-closed PDF PKCS#7 / CMS signature verifier (`verify-pdf-signature`).
 * Extracts `/ByteRange` and `/Contents` from PDF signature dictionaries, validates
 * ByteRange structural invariants fail-closed, verifies CMS detached digest integrity
 * via sandboxed `openssl cms -verify -noverify`, and parses signer certificate metadata
 * via `openssl pkcs7 -print_certs` and `openssl x509`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EngineUnavailableError, PayloadLimitError, PdfPostprocessError } from '../../types';
import {
  SandboxedBufferLimitError,
  SandboxedProcessError,
  SandboxedTimeoutError,
  rethrowSandboxUnavailable,
} from '../../security/process-sandbox';
import { launchSandboxedBinary } from '../../security/sandbox-launcher';
import { cleanupWorkerSandboxDir, createWorkerSandboxDir } from '../../../worker/sandbox';
import { assertPdfHeader } from '../pdf-text-document';
import { getOpensslBinaryPath } from './sign';

export const MAX_PDF_VERIFY_BYTES = 64 * 1024 * 1024;
export const MAX_PDF_SIGNATURES = 32;
export const MAX_CMS_DER_BYTES = 256 * 1024;

const OPENSSL_VERIFY_TIMEOUT_MS = 15_000;
const OPENSSL_VERIFY_MEMORY_LIMIT_MB = 256;
const OPENSSL_VERIFY_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const DICT_SCAN_WINDOW_BYTES = 65_536;
const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]*?-----END CERTIFICATE-----/g;
const BYTE_RANGE_TOKEN_RE = /\/ByteRange\s*\[([^\]]{1,256})\]/g;
const HEX_ONLY_RE = /^[0-9a-fA-F]+$/;

export interface PdfSignatureVerificationEntry {
  byteRangeValid: boolean;
  integrityValid: boolean;
  signer: string | null;
  issuer: string | null;
  validFrom: string | null;
  validTo: string | null;
  subFilter: string | null;
  coversWholeDocument: boolean;
  reason: string | null;
}

export interface PdfSignatureVerificationReport {
  valid: boolean;
  signatureCount: number;
  signatures: PdfSignatureVerificationEntry[];
}

export interface VerifyPdfSignaturesRun {
  signal?: AbortSignal;
}

interface RawSignatureCandidate {
  rawByteRange: string;
  dictSnippet: string;
  byteRangeOffset: number;
}

function extractEnclosingDict(text: string, pos: number): string {
  const minStart = Math.max(0, pos - DICT_SCAN_WINDOW_BYTES);
  const maxEnd = Math.min(text.length, pos + DICT_SCAN_WINDOW_BYTES);

  // Walk backward from `pos` tracking nested << >> to find the owning signature dictionary start.
  let depth = 0;
  let dictStart = minStart;
  for (let i = pos; i >= minStart + 1; i -= 1) {
    if (text[i - 1] === '>' && text[i] === '>') {
      depth += 1;
      i -= 1;
    } else if (text[i - 1] === '<' && text[i] === '<') {
      if (depth === 0) {
        dictStart = i - 1;
        break;
      }
      depth -= 1;
      i -= 1;
    }
  }

  // Walk forward from `dictStart` tracking nested << >> to find the matching closing >>.
  let fwdDepth = 0;
  let dictEnd = maxEnd;
  for (let i = dictStart; i < maxEnd - 1; i += 1) {
    if (text[i] === '<' && text[i + 1] === '<') {
      fwdDepth += 1;
      i += 1;
    } else if (text[i] === '>' && text[i + 1] === '>') {
      fwdDepth -= 1;
      i += 1;
      if (fwdDepth <= 0) {
        dictEnd = i + 1;
        break;
      }
    }
  }
  return text.slice(dictStart, dictEnd);
}

function extractPdfNameField(dictText: string, key: string): string | null {
  const re = new RegExp(`\\/${key}\\s*\\/([^\\s/<>\\[\\]()%]+)`);
  const match = re.exec(dictText);
  return match ? match[1] : null;
}

function decodePdfLiteralOrHex(dictText: string, key: string): string | null {
  const keyRe = new RegExp(`\\/${key}\\s*([(<])`);
  const match = keyRe.exec(dictText);
  if (!match) return null;
  const delim = match[1];
  const start = match.index + match[0].length;
  if (delim === '<') {
    const end = dictText.indexOf('>', start);
    if (end < 0 || end - start > 4096) return null;
    const hex = dictText.slice(start, end).replace(/\s+/g, '');
    if (hex.length === 0 || hex.length % 2 !== 0 || !HEX_ONLY_RE.test(hex)) return null;
    const buf = Buffer.from(hex, 'hex');
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < buf.length; i += 2) {
        out += String.fromCharCode(buf.readUInt16BE(i));
      }
      return out;
    }
    return buf.toString('latin1');
  }
  let out = '';
  let parenDepth = 1;
  for (let i = start; i < dictText.length && out.length < 1024; i += 1) {
    const ch = dictText[i];
    if (ch === '\\' && i + 1 < dictText.length) {
      const next = dictText[i + 1];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      out += ch;
    } else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) return out;
      out += ch;
    } else {
      out += ch;
    }
  }
  return null;
}

function parseByteRangeNumbers(raw: string): [number, number, number, number] | null {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 4) return null;
  const nums: number[] = [];
  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) return null;
    const n = Number(tok);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/** Extracts the exact ASN.1 DER outer SEQUENCE slice, stripping PDF zero-padding safely. */
function sliceExactDerSequence(raw: Buffer): Buffer | null {
  if (raw.length < 2 || raw[0] !== 0x30) return null;
  const firstLen = raw[1];
  let headerBytes = 2;
  let contentLen = 0;
  if ((firstLen & 0x80) === 0) {
    contentLen = firstLen;
  } else {
    const lenOctets = firstLen & 0x7f;
    if (lenOctets === 0 || lenOctets > 4 || raw.length < 2 + lenOctets) return null;
    headerBytes = 2 + lenOctets;
    for (let i = 0; i < lenOctets; i += 1) {
      contentLen = (contentLen << 8) | raw[2 + i];
    }
  }
  const total = headerBytes + contentLen;
  if (total <= 0 || total > raw.length || total > MAX_CMS_DER_BYTES) return null;
  return raw.subarray(0, total);
}

function extractValidatedCmsDer(
  pdf: Buffer,
  range: [number, number, number, number]
): { valid: true; der: Buffer } | { valid: false } {
  const [off1, len1, off2, len2] = range;
  if (off1 !== 0 || len1 <= 0 || len2 <= 0) return { valid: false };
  const gapStart = off1 + len1;
  if (off2 <= gapStart || off2 + len2 > pdf.length) return { valid: false };

  const gapLen = off2 - gapStart;
  if (gapLen < 4 || gapLen > MAX_CMS_DER_BYTES * 2 + 16) return { valid: false };
  const gapText = pdf.subarray(gapStart, off2).toString('latin1').trim();
  if (!gapText.startsWith('<') || !gapText.endsWith('>')) return { valid: false };

  const hex = gapText.slice(1, -1).replace(/\s+/g, '');
  if (hex.length < 4 || hex.length % 2 !== 0 || !HEX_ONLY_RE.test(hex)) return { valid: false };
  const decoded = Buffer.from(hex, 'hex');
  const der = sliceExactDerSequence(decoded);
  if (!der) return { valid: false };
  return { valid: true, der };
}

function selectSignerCertPem(pemBlocks: readonly string[]): string | null {
  if (pemBlocks.length === 0) return null;
  for (const block of pemBlocks) {
    try {
      const cert = new crypto.X509Certificate(block);
      if (!cert.ca) return block;
    } catch {
      // Ignore unparseable cert block and fall back.
    }
  }
  return pemBlocks[0];
}

function parseX509Field(stdout: string, prefix: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(prefix)) {
      const value = line.slice(prefix.length).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

async function runOpensslQuery(
  opensslBin: string,
  args: string[],
  sandboxDir: string,
  maxFileSize: number,
  signal?: AbortSignal
): Promise<{ ok: true; stdout: string } | { ok: false }> {
  try {
    const res = await launchSandboxedBinary(opensslBin, args, {
      cwd: sandboxDir,
      workDir: sandboxDir,
      readDirs: [sandboxDir],
      writeDirs: [sandboxDir],
      timeoutMs: OPENSSL_VERIFY_TIMEOUT_MS,
      maxBuffer: OPENSSL_VERIFY_MAX_BUFFER_BYTES,
      maxFileSize,
      memoryLimitMb: OPENSSL_VERIFY_MEMORY_LIMIT_MB,
      networkIsolated: true,
      expectedOutputBytes: 4096,
      autoStart: false,
      signal,
    });
    return { ok: true, stdout: res.stdout.toString('utf8') };
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (signal?.aborted) throw signal.reason ?? err;
    if (err instanceof SandboxedTimeoutError) {
      throw new PdfPostprocessError('PDF signature verification failed: OpenSSL timed out.');
    }
    if (err instanceof SandboxedBufferLimitError) {
      throw new PdfPostprocessError('PDF signature verification failed: OpenSSL exceeded its output buffer limit.');
    }
    if (err instanceof SandboxedProcessError) {
      return { ok: false };
    }
    throw err;
  }
}

async function verifySingleSignature(
  pdf: Buffer,
  candidate: RawSignatureCandidate,
  opensslBin: string,
  signal?: AbortSignal
): Promise<PdfSignatureVerificationEntry> {
  signal?.throwIfAborted();
  const subFilter = extractPdfNameField(candidate.dictSnippet, 'SubFilter');
  const reason = decodePdfLiteralOrHex(candidate.dictSnippet, 'Reason');
  const parsedRange = parseByteRangeNumbers(candidate.rawByteRange);

  if (!parsedRange) {
    return {
      byteRangeValid: false,
      integrityValid: false,
      signer: null,
      issuer: null,
      validFrom: null,
      validTo: null,
      subFilter,
      coversWholeDocument: false,
      reason,
    };
  }

  const [off1, len1, off2, len2] = parsedRange;
  const extracted = extractValidatedCmsDer(pdf, parsedRange);
  if (!extracted.valid) {
    return {
      byteRangeValid: false,
      integrityValid: false,
      signer: null,
      issuer: null,
      validFrom: null,
      validTo: null,
      subFilter,
      coversWholeDocument: false,
      reason,
    };
  }

  const coversWholeDocument = off1 === 0 && off2 + len2 === pdf.length;
  const signedBytes = Buffer.concat([pdf.subarray(off1, off1 + len1), pdf.subarray(off2, off2 + len2)]);

  const sandboxDir = createWorkerSandboxDir('easyconvert-pdf-verify-');
  try {
    const sigPath = path.join(sandboxDir, 'sig.der');
    const contentPath = path.join(sandboxDir, 'content.bin');
    const outPath = path.join(sandboxDir, 'verified.out');
    const certPath = path.join(sandboxDir, 'signer.pem');
    fs.writeFileSync(sigPath, extracted.der, { mode: 0o600 });
    fs.writeFileSync(contentPath, signedBytes, { mode: 0o600 });

    const maxFileSize = Math.max(2 * 1024 * 1024, signedBytes.length + 1024 * 1024);
    const verifyRes = await runOpensslQuery(
      opensslBin,
      ['cms', '-verify', '-inform', 'DER', '-in', sigPath, '-content', contentPath, '-binary', '-noverify', '-out', outPath],
      sandboxDir,
      maxFileSize,
      signal
    );

    let signer: string | null = null;
    let issuer: string | null = null;
    let validFrom: string | null = null;
    let validTo: string | null = null;

    const certsRes = await runOpensslQuery(
      opensslBin,
      ['pkcs7', '-inform', 'DER', '-in', sigPath, '-print_certs'],
      sandboxDir,
      maxFileSize,
      signal
    );
    if (certsRes.ok) {
      const blocks = certsRes.stdout.match(PEM_CERT_BLOCK_RE) ?? [];
      const leafPem = selectSignerCertPem(blocks);
      if (leafPem) {
        fs.writeFileSync(certPath, leafPem, { mode: 0o600 });
        const x509Res = await runOpensslQuery(
          opensslBin,
          ['x509', '-in', certPath, '-noout', '-subject', '-issuer', '-dates'],
          sandboxDir,
          maxFileSize,
          signal
        );
        if (x509Res.ok) {
          signer = parseX509Field(x509Res.stdout, 'subject=');
          issuer = parseX509Field(x509Res.stdout, 'issuer=');
          validFrom = parseX509Field(x509Res.stdout, 'notBefore=');
          validTo = parseX509Field(x509Res.stdout, 'notAfter=');
        }
      }
    }

    return {
      byteRangeValid: true,
      integrityValid: verifyRes.ok,
      signer,
      issuer,
      validFrom,
      validTo,
      subFilter,
      coversWholeDocument,
      reason,
    };
  } finally {
    cleanupWorkerSandboxDir(sandboxDir);
  }
}

/**
 * Verifies detached PKCS#7 / CMS signatures embedded in a PDF document.
 * Fails closed on invalid inputs, oversized payloads, invalid `/ByteRange` structures, or tampered signed bytes.
 */
export async function verifyPdfSignatures(
  pdf: Buffer,
  run: VerifyPdfSignaturesRun = {}
): Promise<PdfSignatureVerificationReport> {
  run.signal?.throwIfAborted();
  if (!pdf || pdf.length === 0) {
    throw new PdfPostprocessError('PDF buffer is empty.');
  }
  if (pdf.length > MAX_PDF_VERIFY_BYTES) {
    throw new PayloadLimitError(`PDF exceeds maximum signature verification size of ${MAX_PDF_VERIFY_BYTES} bytes.`);
  }
  assertPdfHeader(pdf);

  const opensslBin = getOpensslBinaryPath();
  if (!opensslBin) {
    throw new EngineUnavailableError('openssl', 'OpenSSL binary is not installed or not in PATH.');
  }

  const text = pdf.toString('latin1');
  const candidates: RawSignatureCandidate[] = [];
  const seenOffsets = new Set<number>();
  BYTE_RANGE_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = BYTE_RANGE_TOKEN_RE.exec(text)) !== null) {
    if (candidates.length >= MAX_PDF_SIGNATURES) {
      throw new PayloadLimitError(`PDF contains more than ${MAX_PDF_SIGNATURES} signature ByteRange entries.`);
    }
    if (seenOffsets.has(match.index)) continue;
    seenOffsets.add(match.index);
    candidates.push({
      rawByteRange: match[1],
      dictSnippet: extractEnclosingDict(text, match.index),
      byteRangeOffset: match.index,
    });
  }

  const signatures: PdfSignatureVerificationEntry[] = [];
  for (const candidate of candidates) {
    signatures.push(await verifySingleSignature(pdf, candidate, opensslBin, run.signal));
  }

  const signatureCount = signatures.length;
  const valid = signatureCount > 0 && signatures.every((s) => s.byteRangeValid && s.integrityValid);
  return { valid, signatureCount, signatures };
}
