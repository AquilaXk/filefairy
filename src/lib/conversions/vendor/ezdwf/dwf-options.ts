/*
 * Port of crates/ezdwf-core/src/options.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */

/** Default complete-file safety limit (1 GiB). */
export const DEFAULT_MAX_FILE_SIZE_BYTES = 1024 * 1024 * 1024;
/** Default maximum number of ZIP entries in one DWF package. */
export const DEFAULT_MAX_ARCHIVE_ENTRIES = 10_000;
/** Default maximum uncompressed size of one ZIP entry (256 MiB). */
export const DEFAULT_MAX_ENTRY_SIZE_BYTES = 256 * 1024 * 1024;
/** Default maximum aggregate uncompressed size of all ZIP entries (1 GiB). */
export const DEFAULT_MAX_TOTAL_UNCOMPRESSED_SIZE_BYTES = 1024 * 1024 * 1024;
/** Default maximum ratio of declared uncompressed bytes to compressed bytes. */
export const DEFAULT_MAX_COMPRESSION_RATIO = 1_000;
/** Default maximum XML resource size (16 MiB). */
export const DEFAULT_MAX_XML_SIZE_BYTES = 64 * 1024 * 1024;
/** Default maximum element nesting depth for manifest and descriptor XML. */
export const DEFAULT_MAX_XML_DEPTH = 128;
/** Default maximum number of top-level W2D records in one resource. */
export const DEFAULT_MAX_W2D_RECORDS = 5_000_000;
/** Default maximum number of logical points in one W2D drawable. */
export const DEFAULT_MAX_W2D_POINTS_PER_ENTITY = 1_000_000;
/** Default maximum aggregate number of decoded logical points in one W2D resource. */
export const DEFAULT_MAX_W2D_TOTAL_POINTS = 20_000_000;
/**
 * Default maximum number of drawable entities kept from one W2D resource. Unlike the other W2D limits this one is soft: the decoder keeps the
 * entities decoded before it, reports a `W2D_ENTITY_LIMIT_TRUNCATED` warning, and skips the rest of that resource instead of failing.
 */
export const DEFAULT_MAX_W2D_ENTITIES = 500_000;
/** Default maximum byte length of one W2D string operand (1 MiB). */
export const DEFAULT_MAX_W2D_STRING_SIZE_BYTES = 1024 * 1024;
/** Default maximum parenthesis nesting depth of an extended ASCII W2D record. */
export const DEFAULT_MAX_W2D_NESTING_DEPTH = 128;
/** Default maximum expanded size of one internally compressed W2D stream (256 MiB). */
export const DEFAULT_MAX_W2D_DECOMPRESSED_SIZE_BYTES = 256 * 1024 * 1024;
/** Default maximum number of nested W2D compressed-data wrappers. */
export const DEFAULT_MAX_W2D_COMPRESSION_DEPTH = 4;
/** Default maximum number of visual elements across one XPS FixedPage. */
export const DEFAULT_MAX_XPS_VISUALS = 5_000_000;
/** Default maximum number of path segments across one XPS FixedPage. */
export const DEFAULT_MAX_XPS_PATH_SEGMENTS = 20_000_000;

/** Resource limits applied while identifying and inspecting a DWF package. */
export interface ParseOptions {
  maxFileSize: number;
  maxArchiveEntries: number;
  maxEntrySize: number;
  maxTotalUncompressedSize: number;
  maxCompressionRatio: number;
  maxXmlSize: number;
  maxXmlDepth: number;
  maxW2dRecords: number;
  maxW2dPointsPerEntity: number;
  maxW2dTotalPoints: number;
  maxW2dEntities: number;
  maxW2dStringSize: number;
  maxW2dNestingDepth: number;
  maxW2dDecompressedSize: number;
  maxW2dCompressionDepth: number;
  maxXpsVisuals: number;
  maxXpsPathSegments: number;
}

export function defaultParseOptions(): ParseOptions {
  return {
    maxFileSize: DEFAULT_MAX_FILE_SIZE_BYTES,
    maxArchiveEntries: DEFAULT_MAX_ARCHIVE_ENTRIES,
    maxEntrySize: DEFAULT_MAX_ENTRY_SIZE_BYTES,
    maxTotalUncompressedSize: DEFAULT_MAX_TOTAL_UNCOMPRESSED_SIZE_BYTES,
    maxCompressionRatio: DEFAULT_MAX_COMPRESSION_RATIO,
    maxXmlSize: DEFAULT_MAX_XML_SIZE_BYTES,
    maxXmlDepth: DEFAULT_MAX_XML_DEPTH,
    maxW2dRecords: DEFAULT_MAX_W2D_RECORDS,
    maxW2dPointsPerEntity: DEFAULT_MAX_W2D_POINTS_PER_ENTITY,
    maxW2dTotalPoints: DEFAULT_MAX_W2D_TOTAL_POINTS,
    maxW2dEntities: DEFAULT_MAX_W2D_ENTITIES,
    maxW2dStringSize: DEFAULT_MAX_W2D_STRING_SIZE_BYTES,
    maxW2dNestingDepth: DEFAULT_MAX_W2D_NESTING_DEPTH,
    maxW2dDecompressedSize: DEFAULT_MAX_W2D_DECOMPRESSED_SIZE_BYTES,
    maxW2dCompressionDepth: DEFAULT_MAX_W2D_COMPRESSION_DEPTH,
    maxXpsVisuals: DEFAULT_MAX_XPS_VISUALS,
    maxXpsPathSegments: DEFAULT_MAX_XPS_PATH_SEGMENTS,
  };
}
