/*
 * Port of crates/ezdwf-core/src/format.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */
import { PackageArchive } from './dwf-archive';
import { dwfErrors } from './dwf-error';
import { DWF_PACKAGE_HEADER_LEN, type DwfFormat, type DwfVersion } from './dwf-model';
import type { ParseOptions } from './dwf-options';

function startsWith(data: Uint8Array, prefix: string | number[]): boolean {
  const bytes = typeof prefix === 'string' ? Array.from(prefix, (char) => char.charCodeAt(0)) : prefix;
  if (data.length < bytes.length) return false;
  for (let index = 0; index < bytes.length; index += 1) if (data[index] !== bytes[index]) return false;
  return true;
}

/** Detect a DWF family from bytes, without relying on the filename extension. */
export async function detectFormat(data: Buffer, options: ParseOptions): Promise<DwfFormat> {
  checkFileSize(data, options);

  if (startsWith(data, '(DWF')) {
    const version = parseStreamHeader(data, '(DWF V');
    return version.major >= 6 ? { kind: 'dwf_package', version } : { kind: 'legacy_dwf', version };
  }

  if (startsWith(data, '(W2D')) {
    const version = parseStreamHeader(data, '(W2D V');
    return { kind: 'w2d_stream', version };
  }

  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04]) || startsWith(data, [0x50, 0x4b, 0x05, 0x06])) {
    const archive = PackageArchive.open(data, 0, options);
    if (await archive.looksLikeDwfx(options)) return { kind: 'dwfx' };
  }

  if (data.length < 4) throw dwfErrors.inputTooShort(4, data.length);
  throw dwfErrors.unrecognizedFormat(signatureHex(data));
}

export function checkFileSize(data: Uint8Array, options: ParseOptions): void {
  if (data.length > options.maxFileSize) throw dwfErrors.fileSizeLimitExceeded(data.length, options.maxFileSize);
}

function parseStreamHeader(data: Uint8Array, prefix: string): DwfVersion {
  if (data.length < DWF_PACKAGE_HEADER_LEN) throw dwfErrors.inputTooShort(DWF_PACKAGE_HEADER_LEN, data.length);
  const header = data.subarray(0, DWF_PACKAGE_HEADER_LEN);
  const headerText = Buffer.from(header).toString('latin1');
  if (headerText.slice(0, 6) !== prefix || header[8] !== 0x2e || header[11] !== 0x29) {
    throw dwfErrors.invalidDwfHeader(`expected ${prefix}00.00), got ${JSON.stringify(headerText)}`);
  }
  const major = parseTwoDigits(header.subarray(6, 8));
  if (major === null) throw dwfErrors.invalidDwfHeader('major version is not two decimal digits');
  const minor = parseTwoDigits(header.subarray(9, 11));
  if (minor === null) throw dwfErrors.invalidDwfHeader('minor version is not two decimal digits');
  return { major, minor };
}

function parseTwoDigits(bytes: Uint8Array): number | null {
  if (bytes.length !== 2 || !Array.from(bytes).every((byte) => byte >= 0x30 && byte <= 0x39)) return null;
  return (bytes[0] - 0x30) * 10 + bytes[1] - 0x30;
}

function signatureHex(data: Uint8Array): string {
  return Array.from(data.subarray(0, 16), (byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}
