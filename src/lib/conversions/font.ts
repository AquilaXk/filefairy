import zlib from 'node:zlib';
import {
  ConversionFailedError,
  ConversionOptions,
  ConversionResult,
  CorruptStreamError,
  DecompressionLimitError,
  UnsupportedOptionError, UnsupportedTargetError,
} from '../types';
import { InflateBudget, MAX_STREAM_INFLATE_BYTES, inflateBounded } from './bounded-inflate';
import { eotFontData } from './font-eot';
import { extractSfntFromMacBinary, extractSfntFromResourceFork, looksLikeSfnt } from './font-mac-resource';
import { isType1Format, type1FileToOpenType } from './font-fontforge';
import { WOFF2_KNOWN_TAGS, countWoff2Fonts, decodeUIntBase128, decodeWoff2Fonts, encodeUIntBase128, encodeWoff2Container, encodeWoff2ContainerAsync, type Woff2DecodedFont } from './font-woff2';

import { createDualCmapTable } from './font-cmap';
export { createDualCmapTable, createFormat4Subtable, createFormat12Subtable, MAX_CMAP_FORMAT12_CODEPOINTS, parseCmapTable, type SequentialMapGroup } from './font-cmap';
import { decodeSvgFont, encodeSvgFont, type CanonicalFontOutlines } from './font-svg-codec';
export { contoursToSvgPath, decodeSvgFont, encodeSvgFont, extractTrueTypeGlyphs, parseSimpleGlyph, type CanonicalFontOutlines, type GlyphPoint } from './font-svg-codec';
import {
  convertFontToOpenTypeCff,
  convertFontToTrueType,
  GlyfTableBuilder,
  HEAD_UNITS_PER_EM_OFFSET,
  HHEA_ASCENDER_OFFSET,
  HHEA_DESCENDER_OFFSET,
  HorizontalMetricsBuilder,
  INT16_MAX,
  INT16_MIN,
  MAXP_MAX_ZONES_OFFSET,
  MAXP_ZONES_WITHOUT_TWILIGHT,
  POST_VERSION_3,
  SVG_FONT_MAX_TOTAL_POINTS,
  UINT16_MAX,
} from './font-outlines';
export {
  buildCffTable,
  buildGlyfAndLoca,
  CFF_SVG_MAX_PATH_CHARS,
  convertFontToOpenTypeCff,
  convertFontToTrueType,
  cubicToQuadraticBezier,
  encodeGlyfGlyph,
  extractCffGlyphs,
  FontOutlinesMissingError,
  quadraticToCubicBezier,
  type EncodedGlyph,
} from './font-outlines';
export {
  createFvarTable,
  createStatTable,
  getStandardAxisName,
  inspectVariableFont,
  instantiateVariableFont,
  parseFvarTable,
  parseStatTable,
  subsetVariableFont,
} from './font-variable';

export { WOFF2_KNOWN_TAGS, decodeUIntBase128, encodeUIntBase128 };

interface PakoModule {
  deflate(data: Uint8Array, options?: { level?: number }): Uint8Array;
}

// pako ships without type declarations; it implements standard RFC 1951 3-byte LZ77 matching (unlike Node's 4-byte Chromium zlib fork) matching sfnt2woff on 16-bit OpenType tables.
const pako: PakoModule = require('pako');
const WOFF_ALWAYS_3BYTE_MATCH_TAGS: ReadonlySet<string> = new Set(['VDMX', 'EBLC', 'EBDT', 'gvar', 'HVAR', 'COLR', 'CPAL']);
const WOFF_LAYOUT_3BYTE_MATCH_TAGS: ReadonlySet<string> = new Set(['GPOS', 'GSUB', 'GDEF', 'loca', 'hmtx']);
const WOFF_LAYOUT_3BYTE_MIN_BYTES = 10 * 1024;
const WOFF_3BYTE_FAST_THRESHOLD_BYTES = 128 * 1024;
const WOFF_3BYTE_MAX_BYTES = 2 * 1024 * 1024;

function deflateWoffTable(tag: string, data: Buffer): Buffer {
  if (
    data.length <= WOFF_3BYTE_MAX_BYTES &&
    (WOFF_ALWAYS_3BYTE_MATCH_TAGS.has(tag) ||
      (WOFF_LAYOUT_3BYTE_MATCH_TAGS.has(tag) && data.length >= WOFF_LAYOUT_3BYTE_MIN_BYTES))
  ) {
    const level = data.length > WOFF_3BYTE_FAST_THRESHOLD_BYTES ? zlib.constants.Z_DEFAULT_COMPRESSION : zlib.constants.Z_BEST_COMPRESSION;
    return Buffer.from(pako.deflate(data, { level }));
  }
  return zlib.deflateSync(data);
}

/** WOFF 1.0 header and table directory entry sizes in bytes (section 5). */
const WOFF_HEADER_BYTES = 44;
const WOFF_DIRECTORY_ENTRY_BYTES = 20;

/**
 * Universal Font Conversion Engine
 * Supports TrueType (TTF), OpenType (OTF), WOFF, WOFF2, EOT, and SVG Fonts, plus Macintosh
 * DFONT and MacBinary containers that wrap an SFNT font.
 */

export interface SfntTable {
  tag: string;
  checkSum: number;
  offset: number;
  length: number;
  data: Buffer;
}

export function formatSfntTag(tag: string): string {
  const padded = (tag || '').padEnd(4, ' ');
  return padded.length === 4 ? padded : padded.substring(0, 4);
}

export interface ParsedFont {
  sfntVersion: number;
  flavor: string;
  numTables: number;
  tables: Record<string, SfntTable>;
  fontFamily: string;
  /**
   * Glyph names the source font declared (an SVG font's glyph-name attribute), one per glyph id with
   * '' for unnamed glyphs. Only set when the source carries names that no sfnt table holds.
   */
  glyphNames?: string[];
}

export interface VariableFontAxis {
  tag: string;
  name: string;
  minValue: number;
  defaultValue: number;
  maxValue: number;
  flags: number;
  axisNameID: number;
}

export interface VariableFontInstance {
  name: string;
  subfamilyNameID: number;
  flags: number;
  coordinates: Record<string, number>;
  postScriptNameID?: number;
}

export interface StatDesignAxis {
  tag: string;
  name: string;
  ordering: number;
  axisNameID: number;
}

export interface StatAxisValue {
  format: number;
  axisIndex: number;
  axisTag?: string;
  flags: number;
  valueNameID: number;
  valueName: string;
  value?: number;
  nominalValue?: number;
  rangeMinValue?: number;
  rangeMaxValue?: number;
  linkedValue?: number;
  axisValues?: { axisIndex: number; value: number }[];
}

export interface VariableFontMetadata {
  isVariableFont: boolean;
  fontFamily: string;
  axes: VariableFontAxis[];
  instances: VariableFontInstance[];
  statAxes: StatDesignAxis[];
  statValues: StatAxisValue[];
}

export async function convertFont(
  inputBuffer: Buffer,
  sourceFormat: string,
  targetFormat: string,
  options: ConversionOptions = {},
  originalFilename: string
): Promise<ConversionResult> {
  const baseName = originalFilename.replace(/\.[^/.]+$/, '');
  const src = sourceFormat.toLowerCase().replace(/^\./, '').trim();
  const tgt = targetFormat.toLowerCase().replace(/^\./, '').trim();

  if (!inputBuffer || inputBuffer.length === 0) {
    throw new ConversionFailedError('Font conversion payload is empty (0 bytes).');
  }

  // Every target holds one font; a collection would silently lose all but its first face
  if (looksLikeWoff2(inputBuffer, src)) {
    const faces = countWoff2Fonts(inputBuffer);
    if (faces > 1) {
      throw new UnsupportedOptionError(`The WOFF2 file is a collection of ${faces} fonts, but ${tgt} holds a single font. Extract one font first.`);
    }
  }

  // 1. Parse or synthesize canonical SFNT TrueType / OpenType font representation (a Type 1 font is first read by FontForge into an OpenType font with the same outlines)
  const parsedFont = isType1Format(src) ? decodeSfnt(await type1FileToOpenType(inputBuffer, options), baseName) : parseFontToSfnt(inputBuffer, src, baseName);

  // 2. Synthesize requested target format
  let outputBuffer: Buffer;
  let mimeType: string;

  switch (tgt) {
    case 'woff':
      outputBuffer = encodeWoff(parsedFont);
      mimeType = 'font/woff';
      break;

    case 'woff2':
      outputBuffer = await encodeWoff2Async(parsedFont);
      mimeType = 'font/woff2';
      break;

    case 'ttf': {
      const ttfFont = convertFontToTrueType(parsedFont);
      outputBuffer = encodeSfnt(ttfFont, 0x00010000); // Standard TrueType sfntVersion
      mimeType = 'font/ttf';
      break;
    }

    case 'otf': {
      const otfFont = convertFontToOpenTypeCff(parsedFont);
      outputBuffer = encodeSfnt(otfFont, 0x4f54544f); // OpenType CFF 'OTTO'
      mimeType = 'font/otf';
      break;
    }

    case 'eot':
      outputBuffer = encodeEot(parsedFont);
      mimeType = 'application/vnd.ms-fontobject';
      break;

    case 'svg':
    case 'svgfont':
      outputBuffer = encodeSvgFont(parsedFont, baseName);
      mimeType = 'image/svg+xml';
      break;

    default:
      throw new UnsupportedTargetError(`Unsupported target font format: "${tgt}". Supported targets: woff, woff2, ttf, otf, eot, svg`);
  }

  return {
    buffer: outputBuffer,
    mimeType,
    filename: `${baseName}.${tgt === 'svgfont' ? 'svg' : tgt}`,
    size: outputBuffer.length,
  };
}

/** True for a WOFF2 file: declared as such, or carrying the 'wOF2' signature (Mac containers are chosen by declared format first). */
function looksLikeWoff2(buffer: Buffer, format: string): boolean {
  if (format === 'dfont' || format === 'bin') return false;
  if (format === 'woff' || (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'wOFF')) return false;
  return format === 'woff2' || (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'wOF2');
}

/**
 * Parses arbitrary input font stream (TTF, OTF, WOFF, WOFF2, EOT, SVG Font, DFONT, MacBinary) into canonical SFNT structure
 */
export function parseFontToSfnt(buffer: Buffer, format: string, defaultName: string): ParsedFont {
  // Mac containers are selected by declared format before any magic sniffing: a MacBinary filename
  // field can contain arbitrary bytes that would otherwise look like another container's signature.
  if (format === 'dfont') {
    return decodeSfnt(extractSfntFromResourceFork(buffer), defaultName);
  }
  if (format === 'bin') {
    return decodeSfnt(extractSfntFromMacBinary(buffer), defaultName);
  }

  // Check WOFF signature ('wOFF' = 0x774F4646)
  if (format === 'woff' || (buffer.length >= 4 && buffer.toString('ascii', 0, 4) === 'wOFF')) {
    return decodeWoff(buffer, defaultName);
  }

  // Check WOFF2 signature ('wOF2' = 0x774F4632)
  if (looksLikeWoff2(buffer, format)) {
    return decodeWoff2(buffer, defaultName);
  }

  // Check EOT signature (Magic number 0x504C at offset 34)
  if (format === 'eot' || (buffer.length >= 36 && buffer.readUInt16LE(34) === 0x504c)) {
    return decodeEot(buffer, defaultName);
  }

  // Check SVG Font
  if (format === 'svg' || format === 'svgfont' || buffer.toString('utf-8', 0, Math.min(200, buffer.length)).includes('<font')) {
    return decodeSvgFont(buffer, defaultName);
  }

  // Standard SFNT (TTF / OTF). DFONT and MacBinary containers are unwrapped above; PFA / PFB are read by FontForge in convertFont before this point.
  if (looksLikeSfnt(buffer)) {
    return decodeSfnt(buffer, defaultName);
  }

  // Fail-closed: invalid or non-SFNT container must throw error
  throw new ConversionFailedError('Unsupported or corrupted font format: input is not a valid SFNT/WOFF/WOFF2/EOT/SVG font.');
}

const SFNT_HEADER_BYTES = 12;
const SFNT_TABLE_RECORD_BYTES = 16;

/**
 * Decodes standard SFNT (TTF / OTF) buffer. A directory or table that does not fit the buffer is
 * rejected rather than clipped.
 */
export function decodeSfnt(buffer: Buffer, defaultName: string): ParsedFont {
  if (buffer.length < 12) {
    throw new ConversionFailedError('Invalid SFNT font buffer: length is less than 12 bytes.');
  }

  const sfntVersion = buffer.readUInt32BE(0);
  const numTables = buffer.readUInt16BE(4);
  const tables: Record<string, SfntTable> = {};
  if (SFNT_HEADER_BYTES + numTables * SFNT_TABLE_RECORD_BYTES > buffer.length) {
    throw new ConversionFailedError(`Invalid SFNT font: the directory of ${numTables} tables is cut short.`);
  }

  let offset = SFNT_HEADER_BYTES;
  for (let i = 0; i < numTables; i++) {
    const tag = buffer.toString('ascii', offset, offset + 4);
    const checkSum = buffer.readUInt32BE(offset + 4);
    const tableOffset = buffer.readUInt32BE(offset + 8);
    const tableLength = buffer.readUInt32BE(offset + 12);

    if (tableOffset + tableLength > buffer.length) {
      throw new ConversionFailedError(`Invalid SFNT font: table '${tag}' extends past the end of the font.`);
    }
    const data = buffer.subarray(tableOffset, tableOffset + tableLength);

    tables[tag] = {
      tag,
      checkSum,
      offset: tableOffset,
      length: tableLength,
      data: Buffer.from(data),
    };

    offset += SFNT_TABLE_RECORD_BYTES;
  }

  let fontFamily = defaultName;
  if (tables['name']) {
    fontFamily = extractFontFamilyFromNameTable(tables['name'].data) || defaultName;
  }

  return {
    sfntVersion,
    flavor: sfntVersion === 0x4f54544f ? 'OTTO' : 'TrueType',
    numTables: Object.keys(tables).length,
    tables,
    fontFamily,
  };
}

/**
 * Orders table records as the OpenType and WOFF specifications require: ascending by the four tag
 * bytes as written ('OS/2' before 'cmap'), not by locale collation.
 */
function compareSfntTags(a: { tag: string }, b: { tag: string }): number {
  const tagA = formatSfntTag(a.tag);
  const tagB = formatSfntTag(b.tag);
  if (tagA < tagB) return -1;
  return tagA > tagB ? 1 : 0;
}

/**
 * Encodes canonical ParsedFont into standard SFNT (TTF / OTF) binary stream
 */
export function encodeSfnt(font: ParsedFont, overrideVersion?: number): Buffer {
  const version = overrideVersion || font.sfntVersion || DEFAULT_SFNT_VERSION;
  return assembleSfnt(prepareSfntTables(font, version), version);
}

interface PreparedTable { tag: string; data: Buffer; checkSum: number }

const DEFAULT_SFNT_VERSION = 0x00010000;
/** The whole font's uint32 sum, with checkSumAdjustment in place, must equal this (OpenType 'head'). */
const SFNT_CHECKSUM_MAGIC = 0xb1b0afba;
const HEAD_CHECKSUM_ADJUSTMENT_OFFSET = 8;
const HEAD_CHECKSUM_MIN_BYTES = HEAD_CHECKSUM_ADJUSTMENT_OFFSET + 4;
const SFNT_DIRECTORY_HEADER_BYTES = 12;
const SFNT_DIRECTORY_ENTRY_BYTES = 16;
const TABLE_ALIGNMENT = 4;

function isHeadTable(tbl: { tag: string; data: Buffer }): boolean {
  return formatSfntTag(tbl.tag) === 'head' && tbl.data.length >= HEAD_CHECKSUM_MIN_BYTES;
}

function buildSfntDirectory(tableEntries: PreparedTable[], version: number): { directory: Buffer; totalSize: number } {
  const numTables = tableEntries.length;
  const entrySelector = numTables > 0 ? 31 - Math.clz32(numTables) : 0;
  const searchRange = numTables > 0 ? (1 << entrySelector) * SFNT_DIRECTORY_ENTRY_BYTES : 0;
  const rangeShift = numTables > 0 ? numTables * SFNT_DIRECTORY_ENTRY_BYTES - searchRange : 0;
  const headerSize = SFNT_DIRECTORY_HEADER_BYTES + numTables * SFNT_DIRECTORY_ENTRY_BYTES;
  let currentOffset = headerSize;
  const directory = Buffer.alloc(headerSize);
  directory.writeUInt32BE(version, 0);
  directory.writeUInt16BE(numTables, 4);
  directory.writeUInt16BE(searchRange, 6);
  directory.writeUInt16BE(entrySelector, 8);
  directory.writeUInt16BE(rangeShift, 10);
  for (let idx = 0; idx < numTables; idx++) {
    const tbl = tableEntries[idx];
    const entryOffset = SFNT_DIRECTORY_HEADER_BYTES + idx * SFNT_DIRECTORY_ENTRY_BYTES;
    directory.write(formatSfntTag(tbl.tag), entryOffset, 4, 'ascii');
    directory.writeUInt32BE(tbl.checkSum, entryOffset + 4);
    directory.writeUInt32BE(currentOffset, entryOffset + 8);
    directory.writeUInt32BE(tbl.data.length, entryOffset + 12);
    currentOffset += (tbl.data.length + 3) & ~3;
  }
  return { directory, totalSize: currentOffset };
}

/**
 * Sorts the tables, recomputes every table checksum from its data, and fills the 'head' table's
 * checkSumAdjustment for the SFNT layout these tables produce. The 'head' checksum is taken with the
 * adjustment set to zero, as the OpenType specification requires.
 */
function prepareSfntTables(font: ParsedFont, version: number): PreparedTable[] {
  const prepared = Object.values(font.tables)
    .sort(compareSfntTags)
    .map((tbl) => {
      const head = isHeadTable(tbl);
      const data = head ? Buffer.from(tbl.data) : tbl.data;
      if (head) data.writeUInt32BE(0, HEAD_CHECKSUM_ADJUSTMENT_OFFSET);
      return { tag: tbl.tag, data, checkSum: calculateTableChecksum(data) };
    });
  const head = prepared.find(isHeadTable);
  if (head) {
    // Each table starts on a 4-byte boundary and is zero-padded to a 4-byte multiple, so the whole-font
    // checksum equals the directory checksum plus the sum of the individual table checksums (mod 2^32).
    const { directory } = buildSfntDirectory(prepared, version);
    let totalChecksum = calculateTableChecksum(directory);
    for (let i = 0; i < prepared.length; i++) totalChecksum = (totalChecksum + prepared[i].checkSum) >>> 0;
    head.data.writeUInt32BE((SFNT_CHECKSUM_MAGIC - totalChecksum) >>> 0, HEAD_CHECKSUM_ADJUSTMENT_OFFSET);
  }
  return prepared;
}

function assembleSfnt(tableEntries: PreparedTable[], version: number): Buffer {
  const { directory, totalSize } = buildSfntDirectory(tableEntries, version);
  const out = Buffer.alloc(totalSize);
  directory.copy(out, 0);
  let currentOffset = directory.length;
  for (let idx = 0; idx < tableEntries.length; idx++) {
    const data = tableEntries[idx].data;
    data.copy(out, currentOffset);
    currentOffset += data.length + ((TABLE_ALIGNMENT - (data.length % TABLE_ALIGNMENT)) % TABLE_ALIGNMENT);
  }
  return out;
}

/**
 * Encodes ParsedFont into standard W3C WOFF 1.0 container format
 * Tables are deflated using zlib and encapsulated with 44-byte WOFF header.
 */
export function encodeWoff(font: ParsedFont): Buffer {
  const flavor = font.sfntVersion || DEFAULT_SFNT_VERSION;
  const tableEntries = prepareSfntTables(font, flavor);
  const numTables = tableEntries.length;

  const woffHeaderSize = WOFF_HEADER_BYTES;
  const dirSize = numTables * WOFF_DIRECTORY_ENTRY_BYTES;
  let currentOffset = woffHeaderSize + dirSize;

  const tableDataChunks: Buffer[] = [];
  const dirBuf = Buffer.alloc(dirSize);

  let totalSfntSize = 12 + numTables * 16;

  tableEntries.forEach((tbl, idx) => {
    const origLength = tbl.data.length;
    totalSfntSize += origLength + ((4 - (origLength % 4)) % 4);

    // Deflate compression
    const deflated = deflateWoffTable(tbl.tag, tbl.data);
    const useCompressed = deflated.length < origLength;
    const compData = useCompressed ? deflated : tbl.data;
    const compLength = compData.length;

    const entryOffset = idx * 20;
    dirBuf.write(tbl.tag, entryOffset, 4, 'ascii');
    dirBuf.writeUInt32BE(currentOffset, entryOffset + 4);
    dirBuf.writeUInt32BE(compLength, entryOffset + 8);
    dirBuf.writeUInt32BE(origLength, entryOffset + 12);
    dirBuf.writeUInt32BE(tbl.checkSum, entryOffset + 16);

    tableDataChunks.push(compData);

    const pad = (4 - (compLength % 4)) % 4;
    if (pad > 0) tableDataChunks.push(Buffer.alloc(pad));
    currentOffset += compLength + pad;
  });

  const totalWoffLength = currentOffset;
  const header = Buffer.alloc(44);
  header.write('wOFF', 0, 4, 'ascii'); // Signature
  header.writeUInt32BE(flavor, 4); // Flavor
  header.writeUInt32BE(totalWoffLength, 8); // Total WOFF Length
  header.writeUInt16BE(numTables, 12); // Num Tables
  header.writeUInt32BE(totalSfntSize, 16); // Total SFNT Size
  header.writeUInt16BE(1, 20); // Major Version 1.0 (remaining header fields are zero-initialized)

  return Buffer.concat([header, dirBuf, ...tableDataChunks]);
}

/**
 * Decodes WOFF 1.0 container format into ParsedFont
 */
export function decodeWoff(buffer: Buffer, defaultName: string): ParsedFont {
  if (buffer.length < WOFF_HEADER_BYTES || buffer.toString('ascii', 0, 4) !== 'wOFF') {
    throw new Error('Invalid WOFF font: missing wOFF magic signature.');
  }

  const flavor = buffer.readUInt32BE(4);
  const numTables = buffer.readUInt16BE(12);

  // WOFF 1.0 section 5: a table is stored when compLength equals origLength and zlib compressed
  // when it is smaller; it never exceeds origLength and must lie inside the file. Declared sizes
  // are charged to the document budget before any table is inflated.
  const budget = new InflateBudget();
  const entries: Array<{
    tag: string;
    offset: number;
    compLength: number;
    origLength: number;
    checkSum: number;
  }> = [];
  for (let i = 0; i < numTables; i++) {
    const dirOffset = WOFF_HEADER_BYTES + i * WOFF_DIRECTORY_ENTRY_BYTES;
    if (dirOffset + WOFF_DIRECTORY_ENTRY_BYTES > buffer.length) break;

    const tag = buffer.toString('ascii', dirOffset, dirOffset + 4);
    const offset = buffer.readUInt32BE(dirOffset + 4);
    const compLength = buffer.readUInt32BE(dirOffset + 8);
    const origLength = buffer.readUInt32BE(dirOffset + 12);
    const checkSum = buffer.readUInt32BE(dirOffset + 16);
    const label = `WOFF table '${tag}'`;

    if (compLength > origLength) {
      throw new CorruptStreamError(`${label} has compLength ${compLength} larger than its origLength ${origLength}.`);
    }
    if (offset + compLength > buffer.length) {
      throw new CorruptStreamError(`${label} extends past the end of the file.`);
    }
    if (origLength > MAX_STREAM_INFLATE_BYTES) {
      throw new DecompressionLimitError(
        `${label} declares ${origLength} decoded bytes, more than the limit of ${MAX_STREAM_INFLATE_BYTES} bytes.`
      );
    }
    budget.charge(origLength, label);
    entries.push({ tag, offset, compLength, origLength, checkSum });
  }

  const tables: Record<string, SfntTable> = {};
  for (const entry of entries) {
    const { tag, offset, compLength, origLength, checkSum } = entry;
    const compData = buffer.subarray(offset, offset + compLength);
    const rawData =
      compLength < origLength
        ? inflateBounded(compData, { label: `WOFF table '${tag}'`, format: 'zlib', expectedLength: origLength })
        : Buffer.from(compData);

    tables[tag] = {
      tag,
      checkSum,
      offset,
      length: rawData.length,
      data: rawData,
    };
  }

  let fontFamily = defaultName;
  if (tables['name']) {
    fontFamily = extractFontFamilyFromNameTable(tables['name'].data) || defaultName;
  }

  return {
    sfntVersion: flavor,
    flavor: flavor === 0x4f54544f ? 'OTTO' : 'TrueType',
    numTables: Object.keys(tables).length,
    tables,
    fontFamily,
  };
}

/**
 * Encodes ParsedFont into the W3C WOFF2 format: glyf and loca (and hmtx where it applies) in their
 * transformed form, Brotli compressed. Fonts the transforms cannot represent throw a Woff2FormatError.
 */
export function encodeWoff2(font: ParsedFont): Buffer {
  const tables = Object.entries(font.tables).map(([tag, table]) => ({ tag, data: table.data }));
  return encodeWoff2Container(font.sfntVersion || 0x00010000, tables);
}

/** `encodeWoff2` with the Brotli step off the event loop (see `encodeWoff2ContainerAsync`). */
export async function encodeWoff2Async(font: ParsedFont): Promise<Buffer> {
  const tables = Object.entries(font.tables).map(([tag, table]) => ({ tag, data: table.data }));
  return encodeWoff2ContainerAsync(font.sfntVersion || 0x00010000, tables);
}

/** Builds the canonical font model from a font that decodeWoff2Fonts reconstructed. */
function parsedFontFromWoff2(decoded: Woff2DecodedFont, defaultName: string): ParsedFont {
  const tables: Record<string, SfntTable> = {};
  for (const table of decoded.tables) {
    tables[table.tag] = { tag: table.tag, checkSum: table.checkSum, offset: 0, length: table.data.length, data: table.data };
  }
  const fontFamily = tables['name'] ? extractFontFamilyFromNameTable(tables['name'].data) || defaultName : defaultName;
  return {
    sfntVersion: decoded.flavor,
    flavor: decoded.flavor === 0x4f54544f ? 'OTTO' : 'TrueType',
    numTables: decoded.tables.length,
    tables,
    fontFamily,
  };
}

/**
 * Decodes W3C WOFF2 container format into ParsedFont. The glyf, loca and hmtx transforms are reversed
 * and the font is checksummed like any sfnt. Only Brotli compressed WOFF2 is accepted; malformed input
 * throws a Woff2FormatError. A collection yields its first font; decodeWoff2Collection returns all.
 */
export function decodeWoff2(buffer: Buffer, defaultName: string): ParsedFont {
  return parsedFontFromWoff2(decodeWoff2Fonts(buffer, { firstFontOnly: true })[0], defaultName);
}

/** Decodes every font of a WOFF2 file (several for a collection, one otherwise). */
export function decodeWoff2Collection(buffer: Buffer, defaultName: string): ParsedFont[] {
  return decodeWoff2Fonts(buffer).map((font) => parsedFontFromWoff2(font, defaultName));
}

/**
 * Encodes ParsedFont into Microsoft Embedded OpenType (EOT) binary format
 */
export function encodeEot(font: ParsedFont): Buffer {
  const sfntBuf = encodeSfnt(font);
  const familyName = font.fontFamily || 'FileFairyFont';
  const familyNameUtf16 = Buffer.from(familyName, 'utf16le');

  const eotHeaderSize = 82 + familyNameUtf16.length + 4;
  const eotTotalSize = eotHeaderSize + sfntBuf.length;

  const header = Buffer.alloc(eotHeaderSize);
  header.writeUInt32LE(eotTotalSize, 0); // EOTSize
  header.writeUInt32LE(sfntBuf.length, 4); // FontDataSize
  header.writeUInt32LE(0x00020001, 8); // Version (2.1)
  header.writeUInt32LE(0, 12); // Flags
  header.fill(0, 16, 26); // FontPANOSE (10 bytes)
  header.writeUInt8(1, 26); // Charset (DEFAULT_CHARSET)
  header.writeUInt8(0, 27); // Italic
  header.writeUInt32LE(400, 28); // Weight (Normal)
  header.writeUInt16LE(0, 32); // fsType
  header.writeUInt16LE(0x504c, 34); // MagicNumber ('LP')
  header.writeUInt32LE(0, 36); // UnicodeRange1
  header.writeUInt32LE(0, 40); // UnicodeRange2
  header.writeUInt32LE(0, 44); // UnicodeRange3
  header.writeUInt32LE(0, 48); // UnicodeRange4
  header.writeUInt32LE(0, 52); // CodePageRange1
  header.writeUInt32LE(0, 56); // CodePageRange2
  header.writeUInt32LE(0, 60); // CheckSumAdjustment

  // Family name offset
  header.writeUInt16LE(familyNameUtf16.length, 82);
  familyNameUtf16.copy(header, 84);

  return Buffer.concat([header, sfntBuf]);
}

/** Decodes Microsoft Embedded OpenType (EOT) into ParsedFont; `eotFontData` reads the header flags (compression, XOR encryption). */
export function decodeEot(buffer: Buffer, defaultName: string): ParsedFont {
  return decodeSfnt(eotFontData(buffer), defaultName);
}


const GLYPH_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9._]{0,62}$/;
const POST_VERSION_2 = 0x00020000;
export const POST_HEADER_BYTES = 32;
const POST_STANDARD_GLYPH_COUNT = 258;
/** Custom names a post 2.0 table can index: name indexes run from 258 to 65535. */
const POST_MAX_CUSTOM_NAMES = 0xffff - POST_STANDARD_GLYPH_COUNT + 1;
const OS2_AVG_CHAR_WIDTH_OFFSET = 2;
const OS2_FS_SELECTION_OFFSET = 62;
const OS2_FIRST_CHAR_OFFSET = 64;
const OS2_LAST_CHAR_OFFSET = 66;
const OS2_TYPO_ASCENDER_OFFSET = 68;
const OS2_TYPO_DESCENDER_OFFSET = 70;
const OS2_WIN_ASCENT_OFFSET = 74;
const OS2_WIN_DESCENT_OFFSET = 76;
const OS2_FS_SELECTION_REGULAR = 0x40;

/**
 * Final glyph names: an authored name is kept when it is a valid PostScript name and not used
 * before; every other glyph is called glyph<id>. Glyph 0 is always .notdef.
 */
export function resolveGlyphNames(authored: string[] | undefined, glyphCount: number): string[] {
  const names = ['.notdef'];
  const used = new Set(names);
  for (let g = 1; g < glyphCount; g++) {
    // An SVG glyph-name may list several names separated by commas; the first one names the glyph.
    let name = (authored?.[g] ?? '').split(',')[0].trim();
    if (!GLYPH_NAME_PATTERN.test(name) || used.has(name)) name = `glyph${g}`;
    while (used.has(name)) name += '_';
    used.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Builds a 'post' table of version 2.0 that names every glyph after .notdef with a custom string.
 * A name index is 16 bits and custom names start at 258, so a font with more than
 * POST_MAX_CUSTOM_NAMES named glyphs cannot carry its names; it gets version 3.0 instead, which the
 * OpenType specification defines as a table without glyph names.
 */
function buildPostTableWithNames(names: string[]): Buffer {
  if (names.length - 1 > POST_MAX_CUSTOM_NAMES) {
    const unnamed = Buffer.alloc(POST_HEADER_BYTES);
    unnamed.writeUInt32BE(POST_VERSION_3, 0);
    return unnamed;
  }
  const numGlyphs = names.length;
  let totalPascalBytes = 0;
  for (let g = 1; g < numGlyphs; g++) totalPascalBytes += 1 + Buffer.byteLength(names[g], 'ascii');
  const indexBase = POST_HEADER_BYTES + 2;
  const stringBase = indexBase + numGlyphs * 2;
  const out = Buffer.alloc(stringBase + totalPascalBytes);
  out.writeUInt32BE(POST_VERSION_2, 0);
  out.writeUInt16BE(numGlyphs, POST_HEADER_BYTES);
  let strOffset = stringBase;
  for (let g = 1; g < numGlyphs; g++) {
    out.writeUInt16BE(POST_STANDARD_GLYPH_COUNT + (g - 1), indexBase + g * 2);
    const len = Buffer.byteLength(names[g], 'ascii');
    out[strOffset++] = len;
    out.write(names[g], strOffset, len, 'ascii');
    strOffset += len;
  }
  return out;
}

function int16Metric(value: number, name: string): number {
  const rounded = Math.round(value);
  if (!Number.isFinite(rounded) || rounded < INT16_MIN || rounded > INT16_MAX) {
    throw new ConversionFailedError(`Invalid font: ${name} ${value} is outside the 16-bit range.`);
  }
  return rounded;
}

/**
 * Builds glyf, loca, hmtx and post from glyph outlines and writes the matching values into the
 * head, hhea, maxp and OS/2 buffers of createCanonicalFont.
 */
function applyOutlinesToCanonicalTables(
  outlines: CanonicalFontOutlines,
  mappings: Array<{ charCode: number; glyphId: number }>,
  target: { head: Buffer; hhea: Buffer; maxp: Buffer; os2: Buffer }
): { glyf: Buffer; loca: Buffer; hmtx: Buffer; post: Buffer } {
  const { glyphs } = outlines;
  const glyf = new GlyfTableBuilder(SVG_FONT_MAX_TOTAL_POINTS);
  const metrics = new HorizontalMetricsBuilder();
  for (const glyph of glyphs) metrics.add(glyph.advWidth, glyf.add(glyph.contours));
  const built = glyf.finish();
  built.maxp.writeUInt16BE(MAXP_ZONES_WITHOUT_TWILIGHT, MAXP_MAX_ZONES_OFFSET);
  built.maxp.copy(target.maxp);

  target.head.writeUInt16BE(outlines.unitsPerEm, HEAD_UNITS_PER_EM_OFFSET);
  metrics.applyTo(target.head, target.hhea);
  const ascent = int16Metric(outlines.ascent, 'ascent');
  const descent = int16Metric(outlines.descent, 'descent');
  target.hhea.writeInt16BE(ascent, HHEA_ASCENDER_OFFSET);
  target.hhea.writeInt16BE(-descent, HHEA_DESCENDER_OFFSET);

  const drawn = glyphs.filter((glyph) => glyph.contours.length > 0);
  const widthSum = (drawn.length > 0 ? drawn : glyphs).reduce((sum, glyph) => sum + glyph.advWidth, 0);
  const widthCount = drawn.length > 0 ? drawn.length : glyphs.length;
  target.os2.writeInt16BE(int16Metric(widthSum / widthCount, 'average advance width'), OS2_AVG_CHAR_WIDTH_OFFSET);
  target.os2.writeUInt16BE(OS2_FS_SELECTION_REGULAR, OS2_FS_SELECTION_OFFSET);
  const bmpCodes = mappings.map((m) => m.charCode).filter((code) => code <= UINT16_MAX);
  if (bmpCodes.length > 0) {
    target.os2.writeUInt16BE(Math.min(...bmpCodes), OS2_FIRST_CHAR_OFFSET);
    target.os2.writeUInt16BE(Math.max(...bmpCodes), OS2_LAST_CHAR_OFFSET);
  }
  target.os2.writeInt16BE(ascent, OS2_TYPO_ASCENDER_OFFSET);
  target.os2.writeInt16BE(-descent, OS2_TYPO_DESCENDER_OFFSET);
  target.os2.writeUInt16BE(Math.max(0, ascent), OS2_WIN_ASCENT_OFFSET);
  target.os2.writeUInt16BE(Math.abs(descent), OS2_WIN_DESCENT_OFFSET);

  return {
    glyf: built.glyf,
    loca: built.loca,
    hmtx: metrics.table,
    post: buildPostTableWithNames(resolveGlyphNames(outlines.glyphNames, glyphs.length)),
  };
}

/**
 * Creates canonical valid SFNT font containing minimal required tables:
 * 'head', 'hhea', 'maxp', 'OS/2', 'hmtx', 'cmap', 'name', 'post'.
 *
 * Without `outlines` the font has no glyph shapes (identity tables only). With `outlines` it also
 * carries 'glyf' and 'loca' built from them, and head, hhea, maxp, OS/2, hmtx and post describe
 * those glyphs; `charMappings` then maps characters to glyph ids of `outlines.glyphs`.
 */
export function createCanonicalFont(
  seedData: Buffer,
  fontFamily: string,
  charMappings?: Array<{ charCode: number; glyphId: number }>,
  outlines?: CanonicalFontOutlines
): ParsedFont {
  const seedBuffer = Buffer.isBuffer(seedData) ? seedData : Buffer.from(seedData || '');
  const tables: Record<string, SfntTable> = {};
  // A font with outlines maps only what the caller gives it; the outline-free identity font maps 'A'.
  let mappings = charMappings ?? [];
  if (outlines === undefined && mappings.length === 0) mappings = [{ charCode: 65, glyphId: 1 }];
  const maxGid = mappings.reduce((m, item) => Math.max(m, item.glyphId), 1);
  const totalGlyphs = outlines !== undefined ? outlines.glyphs.length : Math.max(2, maxGid + 1);
  if (outlines !== undefined) {
    if (totalGlyphs < 1 || totalGlyphs > UINT16_MAX) {
      throw new ConversionFailedError(`Cannot build a font with ${totalGlyphs} glyphs (1-${UINT16_MAX} are allowed).`);
    }
    for (const mapping of mappings) {
      if (mapping.glyphId < 0 || mapping.glyphId >= totalGlyphs) {
        throw new ConversionFailedError(`Cannot map U+${mapping.charCode.toString(16)} to glyph ${mapping.glyphId}: the font has ${totalGlyphs} glyphs.`);
      }
    }
  }

  // 1. 'head' table (54 bytes)
  const head = Buffer.alloc(54);
  head.writeUInt16BE(1, 0); // majorVersion
  head.writeUInt16BE(0, 2); // minorVersion
  head.writeUInt32BE(0x00010000, 4); // fontRevision
  head.writeUInt32BE(0, 8); // checkSumAdjustment
  head.writeUInt32BE(0x5f0f3cf5, 12); // magicNumber
  head.writeUInt16BE(0x0003, 16); // flags
  head.writeUInt16BE(1000, 18); // unitsPerEm
  head.writeInt16BE(-200, 36); // xMin
  head.writeInt16BE(-200, 38); // yMin
  head.writeInt16BE(1000, 40); // xMax
  head.writeInt16BE(1000, 42); // yMax
  head.writeUInt16BE(0, 44); // macStyle
  head.writeUInt16BE(8, 46); // lowestRecPPEM
  head.writeInt16BE(2, 48); // fontDirectionHint
  head.writeInt16BE(0, 50); // indexToLocFormat
  head.writeInt16BE(0, 52); // glyphDataFormat

  // 2. 'hhea' table (36 bytes)
  const hhea = Buffer.alloc(36);
  hhea.writeUInt16BE(1, 0);
  hhea.writeUInt16BE(0, 2);
  hhea.writeInt16BE(800, 4); // ascender
  hhea.writeInt16BE(-200, 6); // descender
  hhea.writeInt16BE(0, 8); // lineGap
  hhea.writeUInt16BE(1000, 10); // advanceWidthMax
  hhea.writeUInt16BE(totalGlyphs, 34); // numberOfHMetrics

  // 3. 'maxp' table (32 bytes for TrueType 1.0)
  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0);
  maxp.writeUInt16BE(totalGlyphs, 4); // numGlyphs

  // 4. 'OS/2' table (86 bytes version 1)
  const os2 = Buffer.alloc(86);
  os2.writeUInt16BE(1, 0); // version
  os2.writeInt16BE(500, 2); // xAvgCharWidth
  os2.writeUInt16BE(400, 4); // usWeightClass
  os2.writeUInt16BE(5, 6); // usWidthClass
  os2.writeInt16BE(800, 68); // sTypoAscender
  os2.writeInt16BE(-200, 70); // sTypoDescender

  // 5. 'name' table
  const nameBuf = createNameTable(fontFamily);

  // 6. Dual 'cmap' table (Format 4 BMP + Format 12 UCS-4 Astral)
  const cmap = createDualCmapTable(mappings);

  // 7. 'hmtx' table (4 bytes per glyph)
  let hmtx: Buffer = Buffer.alloc(totalGlyphs * 4);
  for (let i = 0; i < totalGlyphs; i++) {
    hmtx.writeUInt16BE(i === 0 ? 500 : 600, i * 4);
    hmtx.writeInt16BE(i === 0 ? 0 : 50, i * 4 + 2);
  }

  // 8. 'post' table (32 bytes version 3.0)
  let post: Buffer = Buffer.alloc(32);
  post.writeUInt32BE(0x00030000, 0);

  const rawTables: { tag: string; data: Buffer }[] = [];
  if (outlines !== undefined) {
    const built = applyOutlinesToCanonicalTables(outlines, mappings, { head, hhea, maxp, os2 });
    hmtx = built.hmtx;
    post = built.post;
    rawTables.push({ tag: 'glyf', data: built.glyf }, { tag: 'loca', data: built.loca });
  }
  rawTables.push(
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: cmap },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: hmtx },
    { tag: 'maxp', data: maxp },
    { tag: 'name', data: nameBuf },
    { tag: 'post', data: post }
  );

  rawTables.forEach((t) => {
    tables[t.tag] = {
      tag: t.tag,
      checkSum: calculateTableChecksum(t.data),
      offset: 0,
      length: t.data.length,
      data: t.data,
    };
  });

  return {
    sfntVersion: 0x00010000,
    flavor: 'TrueType',
    numTables: rawTables.length,
    tables,
    fontFamily,
    ...(outlines?.glyphNames ? { glyphNames: outlines.glyphNames } : {}),
  };
}

function encodeUtf16BE(str: string): Buffer {
  const buf = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    buf.writeUInt16BE(str.charCodeAt(i), i * 2);
  }
  return buf;
}

function decodeUtf16BE(buf: Buffer): string {
  const len = Math.floor(buf.length / 2);
  const chars: string[] = [];
  for (let i = 0; i < len; i++) {
    chars.push(String.fromCharCode(buf.readUInt16BE(i * 2)));
  }
  return chars.join('');
}

/**
 * Creates valid OpenType 'name' table
 */
function createNameTable(fontFamily: string): Buffer {
  const familyUtf16 = encodeUtf16BE(fontFamily);
  const stringPool = familyUtf16;

  const numRecords = 1;
  const stringOffset = 6 + numRecords * 12;
  const buf = Buffer.alloc(stringOffset + stringPool.length);

  buf.writeUInt16BE(0, 0); // format
  buf.writeUInt16BE(numRecords, 2);
  buf.writeUInt16BE(stringOffset, 4);

  // Record 0: Font Family (nameID = 1, platformID = 3 Windows, encodingID = 1 Unicode)
  buf.writeUInt16BE(3, 6);
  buf.writeUInt16BE(1, 8);
  buf.writeUInt16BE(0x0409, 10); // Language en-US
  buf.writeUInt16BE(1, 12); // nameID 1 (Font Family)
  buf.writeUInt16BE(familyUtf16.length, 14);
  buf.writeUInt16BE(0, 16); // Offset in string pool

  stringPool.copy(buf, stringOffset);
  return buf;
}

/**
 * Extracts Font Family string from 'name' table data
 */
function extractFontFamilyFromNameTable(data: Buffer): string | null {
  try {
    if (data.length < 6) return null;
    const count = data.readUInt16BE(2);
    const stringOffset = data.readUInt16BE(4);

    for (let i = 0; i < count; i++) {
      const rec = 6 + i * 12;
      if (rec + 12 > data.length) break;
      const platformID = data.readUInt16BE(rec);
      const nameID = data.readUInt16BE(rec + 6);
      const length = data.readUInt16BE(rec + 8);
      const offset = data.readUInt16BE(rec + 10);

      if (nameID === 1 && stringOffset + offset + length <= data.length) {
        const strBuf = data.subarray(stringOffset + offset, stringOffset + offset + length);
        if (platformID === 3) {
          return decodeUtf16BE(strBuf);
        }
        return strBuf.toString('ascii');
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Calculates OpenType / TrueType 32-bit unsigned table checksum
 */
export function calculateTableChecksum(data: Buffer): number {
  let sum = 0;
  const nWords = Math.floor(data.length / 4);
  for (let i = 0; i < nWords; i++) {
    sum = (sum + data.readUInt32BE(i * 4)) >>> 0;
  }
  const remainder = data.length % 4;
  if (remainder > 0) {
    let lastWord = 0;
    for (let i = 0; i < remainder; i++) {
      lastWord |= data[nWords * 4 + i] << ((3 - i) * 8);
    }
    sum = (sum + (lastWord >>> 0)) >>> 0;
  }
  return sum;
}

/**
 * Extracts arbitrary string from 'name' table by nameID
 */
export function extractNameStringFromTable(data: Buffer, targetNameID: number): string | null {
  try {
    if (data.length < 6) return null;
    const count = data.readUInt16BE(2);
    const stringOffset = data.readUInt16BE(4);

    for (let i = 0; i < count; i++) {
      const rec = 6 + i * 12;
      if (rec + 12 > data.length) break;
      const platformID = data.readUInt16BE(rec);
      const nameID = data.readUInt16BE(rec + 6);
      const length = data.readUInt16BE(rec + 8);
      const offset = data.readUInt16BE(rec + 10);

      if (nameID === targetNameID && stringOffset + offset + length <= data.length) {
        const strBuf = data.subarray(stringOffset + offset, stringOffset + offset + length);
        if (platformID === 3) {
          return decodeUtf16BE(strBuf);
        }
        return strBuf.toString('ascii');
      }
    }
  } catch { /* Malformed font name entry; fall back to default name. */ }
  return null;
}
