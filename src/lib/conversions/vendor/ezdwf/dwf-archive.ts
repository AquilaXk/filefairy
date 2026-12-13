/*
 * Port of crates/ezdwf-core/src/package/archive.rs and package/path.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The Rust `zip` crate is replaced by the repository's ZIP reader (archive-zip-reader.ts), which finds the shift of a prefixed archive from the end records,
 * checks every local header against the central directory and refuses overlapping entries. The size, entry-count, ratio and name limits of the Rust code are
 * kept as they are.
 */
import { ArchivePasswordRequiredError, DecompressionLimitError, UnsupportedArchiveMethodError } from '../../../types';
import { UnsafeArchiveError } from '../../archive-extraction-safety';
import { readValidatedZipEntry, readZipDirectory, validateZipArchive, type ValidatedZipArchive, type ZipArchiveEntry, type ZipDirectory, type ZipDirectoryEntry } from '../../archive-zip-reader';
import { dwfErrors, DwfError } from './dwf-error';
import type { ArchiveEntry } from './dwf-model';
import type { ParseOptions } from './dwf-options';

/**
 * Normalize the slash variants found in historical DWF archives without allowing the resulting name to escape a logical package root.
 */
export function normalizeEntryName(name: string): string {
  const invalid = (reason: string) => dwfErrors.invalidEntryName(name, reason);
  if (name === '') throw invalid('the name is empty');
  if (name.includes('\0')) throw invalid('the name contains NUL');
  if (name.startsWith('/') || name.startsWith('\\')) throw invalid('absolute paths are not allowed');

  const parts: string[] = [];
  for (const part of name.split(/[/\\]/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw invalid('parent traversal is not allowed');
    if (parts.length === 0 && isDrivePrefix(part)) throw invalid('drive-prefixed paths are not allowed');
    parts.push(part);
  }
  if (parts.length === 0) throw invalid('the normalized name is empty');
  return parts.join('/');
}

function isDrivePrefix(component: string): boolean {
  return component.length >= 2 && /[A-Za-z]/.test(component[0]) && component[1] === ':';
}

const METHOD_LABELS = new Map<number, string>([
  [0, 'Stored'],
  [8, 'Deflated'],
]);

export class PackageArchive {
  private readonly entryList: ArchiveEntry[] = [];
  private readonly entryIndices = new Map<string, number>();
  private validated: ValidatedZipArchive | null = null;

  private constructor(
    private readonly data: Buffer,
    private readonly directory: ZipDirectory,
    private readonly options: ParseOptions
  ) {}

  /** `prefixLen` is kept for parity with the Rust signature; the end records of the ZIP locate the real offset. */
  static open(data: Buffer, prefixLen: number, options: ParseOptions): PackageArchive {
    if (prefixLen > data.length) {
      throw dwfErrors.invalidArchive(`package prefix is ${prefixLen} bytes but input is only ${data.length} bytes`);
    }
    let directory: ZipDirectory;
    try {
      directory = readZipDirectory(data, { MAX_FILES: options.maxArchiveEntries });
    } catch (error) {
      if (error instanceof DwfError) throw error;
      const message = (error as Error).message;
      if (/file count|exceeds limit/i.test(message)) {
        throw dwfErrors.archiveEntryLimitExceeded(Number.parseInt(/\((\d+)\)/.exec(message)?.[1] ?? '0', 10), options.maxArchiveEntries);
      }
      throw dwfErrors.invalidArchive(message);
    }
    const archive = new PackageArchive(data, directory, options);
    if (directory.entries.length > options.maxArchiveEntries) {
      throw dwfErrors.archiveEntryLimitExceeded(directory.entries.length, options.maxArchiveEntries);
    }

    let totalUncompressed = 0;
    directory.entries.forEach((file: ZipDirectoryEntry, index: number) => {
      const originalName = file.name;
      const normalizedName = normalizeEntryName(originalName);
      const uncompressedSize = file.uncompressedSize;
      const compressedSize = file.compressedSize;

      if (uncompressedSize > options.maxEntrySize) throw dwfErrors.entrySizeLimitExceeded(originalName, uncompressedSize, options.maxEntrySize);
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > options.maxTotalUncompressedSize) {
        throw dwfErrors.totalUncompressedSizeLimitExceeded(totalUncompressed, options.maxTotalUncompressedSize);
      }
      const ratio = uncompressedSize === 0 ? 0 : Math.floor(uncompressedSize / Math.max(compressedSize, 1));
      if (ratio > options.maxCompressionRatio) throw dwfErrors.compressionRatioLimitExceeded(originalName, ratio, options.maxCompressionRatio);

      const previousIndex = archive.entryIndices.get(normalizedName);
      if (previousIndex !== undefined) {
        throw dwfErrors.duplicateEntryName(normalizedName, archive.entryList[previousIndex].originalName, originalName);
      }
      archive.entryIndices.set(normalizedName, index);
      archive.entryList.push({
        originalName,
        normalizedName,
        compressedSize,
        uncompressedSize,
        compressionMethod: METHOD_LABELS.get(file.method) ?? `Unsupported(${file.method})`,
        isDirectory: originalName.endsWith('/') || originalName.endsWith('\\'),
        encrypted: file.isEncrypted,
      });
    });
    return archive;
  }

  entries(): readonly ArchiveEntry[] {
    return this.entryList;
  }

  contains(normalizedName: string): boolean {
    return this.entryIndices.has(normalizedName);
  }

  private ensureValidated(): ValidatedZipArchive {
    if (this.validated === null) {
      this.validated = validateZipArchive(this.data, this.directory, {
        limits: {
          MAX_FILES: this.options.maxArchiveEntries,
          MAX_UNCOMPRESSED_SIZE: this.options.maxTotalUncompressedSize,
          MAX_RATIO: this.options.maxCompressionRatio,
        },
      });
    }
    return this.validated;
  }

  async readEntry(normalizedName: string, limit: number): Promise<Buffer> {
    const index = this.entryIndices.get(normalizedName);
    if (index === undefined) throw dwfErrors.missingEntry(normalizedName);
    const entry = this.entryList[index];
    if (entry.encrypted) throw dwfErrors.encryptedEntry(entry.originalName);
    if (entry.uncompressedSize > limit) throw dwfErrors.xmlSizeLimitExceeded(normalizedName, entry.uncompressedSize, limit);
    let file: ZipArchiveEntry;
    try {
      const validated = this.ensureValidated();
      file = await readValidatedZipEntry(this.data, this.directory, validated, index, {
        MAX_UNCOMPRESSED_SIZE: this.options.maxTotalUncompressedSize,
        MAX_RATIO: this.options.maxCompressionRatio,
      });
    } catch (error) {
      if (error instanceof DwfError) throw error;
      if (error instanceof ArchivePasswordRequiredError) {
        const offending = this.entryList.find((candidate) => candidate.encrypted)?.originalName ?? entry.originalName;
        throw dwfErrors.encryptedEntry(offending);
      }
      if (error instanceof DecompressionLimitError) {
        if (/ratio/i.test(error.message)) {
          const ratio = entry.uncompressedSize === 0 ? 0 : Math.floor(entry.uncompressedSize / Math.max(entry.compressedSize, 1));
          throw dwfErrors.compressionRatioLimitExceeded(entry.originalName, ratio, this.options.maxCompressionRatio);
        }
        throw dwfErrors.entrySizeLimitExceeded(entry.originalName, entry.uncompressedSize, this.options.maxTotalUncompressedSize);
      }
      if (error instanceof UnsupportedArchiveMethodError) throw dwfErrors.unsupportedFormat(error.message);
      if (error instanceof UnsafeArchiveError) throw dwfErrors.invalidEntryName(entry.originalName, error.message);
      throw dwfErrors.invalidArchive(`failed to read ${JSON.stringify(normalizedName)}: ${(error as Error).message}`);
    }
    if (file.buffer.length > limit) throw dwfErrors.xmlSizeLimitExceeded(normalizedName, file.buffer.length, limit);
    if (file.buffer.length !== entry.uncompressedSize) {
      throw dwfErrors.invalidArchive(`entry ${JSON.stringify(normalizedName)} declared ${entry.uncompressedSize} bytes but decoded to ${file.buffer.length} bytes`);
    }
    return file.buffer;
  }

  /** XPS viewers need a FixedDocumentSequence (.fdseq); DWFx writers that skip the XPS half still carry the DWF document sequence (.dwfseq). */
  async looksLikeDwfx(options: ParseOptions): Promise<boolean> {
    if (!this.contains('[Content_Types].xml') || !this.contains('_rels/.rels')) return false;
    const entryExtension = (suffix: string) => this.entryList.some((entry) => entry.normalizedName.toLowerCase().endsWith(suffix));
    const hasXpsSequence = entryExtension('.fdseq');
    const hasDwfSequence = entryExtension('.dwfseq');
    if (!hasXpsSequence && !hasDwfSequence) return false;
    if (hasDwfSequence && !hasXpsSequence) return true;
    const contentTypes = await this.readEntry('[Content_Types].xml', options.maxXmlSize);
    return contentTypes.toString('utf-8').toLowerCase().includes('fixeddocumentsequence');
  }

  /** Normalized entry names, for content classification. */
  entryNames(): string[] {
    return this.entryList.map((entry) => entry.normalizedName);
  }
}
