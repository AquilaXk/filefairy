/*
 * Port of crates/ezdwf-core/src/w2d/decoder.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The control flow, the record layouts and the error messages follow the Rust file function by function. Rust integer types become JavaScript numbers with
 * the same range checks where a value is narrowed; `Arc<W2dRendition>` snapshots are shared object references.
 */
import { dwfErrors, DwfError } from './dwf-error';
import type { Diagnostic, DiagnosticSeverity } from './dwf-model';
import type { ParseOptions } from './dwf-options';
import { nodeList, nodeNumbers, nodeText, parseRecord, type Node } from './w2d-ascii';
import { expandLz, expandZlib, W2dExpandError } from './w2d-compression';
import {
  defaultW2dRendition,
  type W2dBlockRef,
  type W2dColoredPoint,
  type W2dEmbeddedFont,
  type W2dGeometry,
  type W2dLayer,
  type W2dPoint,
  type W2dRendition,
  type W2dSourceSpan,
  type W2dStream,
  type W2dUnits,
  type W2dViewport,
} from './w2d-model';
import { parseF64, parseSigned, parseUnsigned } from './rust-parse';
import { W2dEntityStore } from './w2d-entity-store';

type Color = [number, number, number, number];

const W2D_HEADER_PREFIX = 'V';
/** First W2D revision (decimal hundredths) whose binary text opcode carries the trailing reserved option vector after the bounds. */
const TEXT_RESERVED_OPTION_REVISION = 55;
/**
 * First revision whose binary Set Font starts with a field mask. Earlier streams (WHIP! 2.0 era, 00.30 and before) store a counted name followed by fixed
 * style, charset and pitch/family fields.
 */
const FONT_FIELD_MASK_REVISION = 31;
/**
 * First revision whose Draw Text opcodes no longer carry font attributes inline: before it, 0x18 stores rotation and height and 'x' stores the whole font
 * geometry ahead of the string.
 */
const TEXT_ATTRIBUTES_REMOVED_REVISION = 32;
/** First revision whose binary Set Color operand is RGBA; earlier streams store BGRA. */
const COLOR_RGBA_REVISION = 33;
const U16_MAX = 0xffff;

/**
 * Decode a standalone W2D display-list resource. Package-level role, MIME, transform, and clip metadata are attached by the DWF package reader after this
 * function returns.
 */
export function decodeW2d(data: Uint8Array, resource: string, options: ParseOptions): W2dStream {
  const sourceLimit = Math.min(options.maxFileSize, options.maxEntrySize);
  if (data.length > sourceLimit) throw dwfErrors.w2dSourceSizeLimitExceeded(resource, data.length, sourceLimit);
  return new Decoder(data, resource, options).decode();
}

interface SourceLocation {
  offset: number;
  length: number;
  decodedOffset: number | null;
  compressionDepth: number;
}

interface SourceSegment {
  start: number;
  end: number;
  location: SourceLocation;
}

function advanceSourceLocation(location: SourceLocation, amount: number): SourceLocation {
  const advanced = { ...location };
  if (advanced.compressionDepth === 0) {
    advanced.offset += amount;
  } else {
    advanced.decodedOffset = advanced.decodedOffset === null ? null : advanced.decodedOffset + amount;
  }
  return advanced;
}

function hex4(value: number): string {
  return value.toString(16).toUpperCase().padStart(4, '0');
}

/** Rust `{:.1}` of a float. */
function fixed1(value: number): string {
  return value.toFixed(1);
}

const isNotNull = <T>(value: T | null): value is T => value !== null;

class Decoder {
  data: Uint8Array;
  /** Piecewise source mappings. The number of entries grows with compressed wrappers, not with the number of input or expanded bytes. */
  sourceSegments: SourceSegment[];
  sourceSize: number;
  position = 0;
  recordCount = 0;
  totalPoints = 0;
  currentPoint: W2dPoint = { x: 0, y: 0 };
  rendition: W2dRendition = defaultW2dRendition();
  layerDefinitions = new Map<number, W2dLayer>();
  units: W2dUnits | null = null;
  viewports: W2dViewport[] = [];
  currentColorMap: Color[] = [];
  colorMaps: Color[][] = [];
  embeddedFonts: W2dEmbeddedFont[] = [];
  blockRefs: W2dBlockRef[] = [];
  entities = new W2dEntityStore();
  /** Rendition snapshot shared by consecutive entities until the state changes. */
  sharedRenditionSnapshot: W2dRendition | null = null;
  /** Every snapshot made so far by a short key of the pen, so that a state that comes back is not copied again. */
  renditionPool = new Map<string, W2dRendition[]>();
  /** Interned opcode labels so every source span of one opcode shares an allocation. */
  opcodeNames = new Map<string, string>();
  /** Set once `maxW2dEntities` drawables were kept; later drawables are skipped. */
  entityLimitReached = false;
  diagnostics: Diagnostic[] = [];
  version: string | null = null;
  sourceFormat: string | null = null;
  complete = true;
  endOfDwfSeen = false;
  compressedBlocks = 0;

  constructor(
    data: Uint8Array,
    private readonly resource: string,
    private readonly options: ParseOptions
  ) {
    this.data = Uint8Array.from(data);
    this.sourceSegments =
      data.length === 0 ? [] : [{ start: 0, end: data.length, location: { offset: 0, length: data.length, decodedOffset: null, compressionDepth: 0 } }];
    this.sourceSize = data.length;
  }

  decode(): W2dStream {
    this.skipWhitespace();
    if (this.peek() !== 0x28) throw this.errorAt(0, 'missing (W2D Vxx.xx) or (DWF Vxx.xx) header');
    const headerStart = this.position;
    const headerEnd = this.scanExtendedAscii(headerStart);
    this.position = headerEnd;
    this.bumpRecordCount();
    const header = this.data.slice(headerStart, headerEnd);
    this.parseHeader(header, headerStart);

    while (this.position < this.data.length) {
      this.skipWhitespace();
      if (this.position === this.data.length) break;
      this.bumpRecordCount();
      const start = this.position;
      try {
        if (!this.decodeRecord(start)) break;
      } catch (error) {
        if (!(error instanceof DwfError) || !this.truncateOnRecordError(start, error)) throw error;
        break;
      }
      if (this.entityLimitReached) break;
    }

    this.entities.trim();
    const bounds = this.entities.logicalBounds();
    return {
      href: this.resource,
      role: '',
      mime: '',
      sourceFormat: this.sourceFormat ?? 'w2d',
      version: this.version ?? '',
      sourceSize: this.sourceSize,
      decompressedSize: this.data.length,
      compressedBlocks: this.compressedBlocks,
      complete: this.complete,
      endOfDwfSeen: this.endOfDwfSeen,
      logicalBounds: bounds,
      transform: null,
      clip: null,
      units: this.units,
      layers: [...this.layerDefinitions.entries()].sort((a, b) => a[0] - b[0]).map(([, layer]) => layer),
      viewports: this.viewports,
      colorMaps: this.colorMaps,
      embeddedFonts: this.embeddedFonts,
      blockRefs: this.blockRefs,
      entities: this.entities,
      diagnostics: this.diagnostics,
    };
  }

  /** Decode one record starting at `start`. Returns false when the stream cannot be continued (an unskippable extended binary record). */
  decodeRecord(start: number): boolean {
    const byte = this.peek() as number;
    if (byte === 0x28) {
      const end = this.scanExtendedAscii(start);
      this.position = end;
      this.decodeExtendedAscii(start, end);
      return true;
    }
    if (byte === 0x7b) return this.decodeExtendedBinary(start);
    this.position += 1;
    this.decodeSingleByte(byte, start);
    return true;
  }

  /**
   * Partial results: when a record cannot be decoded (an opcode this decoder does not know, or operands that do not parse), keep every entity decoded
   * before it, stop this stream at the record start, and report a `W2D_STREAM_TRUNCATED` warning. Resource limits are never recovered from, and a stream
   * that decoded nothing drawable still fails with the original error so that unrelated input keeps failing closed.
   */
  truncateOnRecordError(start: number, error: DwfError): boolean {
    let opcode: string | null;
    if (error.kind === 'UnsupportedW2dOpcode') {
      opcode = /opcode (.*) in /s.exec(error.message)?.[1] ?? null;
    } else if (error.kind === 'InvalidW2d') {
      const byte = this.data[start];
      opcode = byte === undefined ? null : printableOpcode(byte);
    } else {
      return false;
    }
    if (this.entities.length === 0) return false;
    const total = Math.max(this.data.length, 1);
    const consumedPercent = (start * 100) / total;
    const message = `W2D stream stopped at byte offset ${start} of ${total} decoded bytes (${fixed1(consumedPercent)}%): ${error.message}; kept ${this.entities.length} entities decoded before it`;
    const location = this.sourceLocation(start);
    const sourceOffset = location === null ? null : location.offset;
    this.complete = false;
    this.pushDiagnostic(
      'W2D_STREAM_TRUNCATED',
      'warning',
      message,
      'kept the entities decoded before the record and skipped the rest of this W2D resource',
      start,
      opcode
    );
    const diagnostic = this.diagnostics[this.diagnostics.length - 1];
    diagnostic.details.set('consumed_bytes', String(start));
    diagnostic.details.set('decoded_bytes', String(total));
    diagnostic.details.set('consumed_percent', fixed1(consumedPercent));
    diagnostic.details.set('entities_kept', String(this.entities.length));
    diagnostic.details.set('error', error.message);
    if (sourceOffset !== null) diagnostic.details.set('source_offset', String(sourceOffset));
    this.position = this.data.length;
    return true;
  }

  /** Decimal W2D revision (00.50 -> 50, 06.00 -> 600); unknown is treated as the newest layout. */
  revision(): number {
    return (this.version === null ? null : decimalRevision(this.version)) ?? U16_MAX;
  }

  parseHeader(raw: Uint8Array, offset: number): void {
    const parsed = parseRecord(raw, this.resource, offset, this.options);
    const values = nodeList(parsed);
    if (values === undefined) throw this.errorAt(offset, 'header is not a list');
    const headerKind = nodeText(values[0]);
    if (headerKind === undefined) throw this.errorAt(offset, 'W2D/DWF header opcode is missing');
    if (headerKind !== 'W2D' && headerKind !== 'DWF') throw this.errorAt(offset, 'expected a W2D or legacy DWF header');
    let version = nodeText(values[1]);
    if (version === undefined) throw this.errorAt(offset, 'W2D header version is missing');
    if (version.startsWith(W2D_HEADER_PREFIX)) version = version.slice(W2D_HEADER_PREFIX.length);
    const dot = version.indexOf('.');
    if (dot < 0) throw this.errorAt(offset, 'W2D header version must contain a decimal point');
    const major = version.slice(0, dot);
    const minor = version.slice(dot + 1);
    if (Buffer.byteLength(major) !== 2 || Buffer.byteLength(minor) !== 2 || !/^\d+$/.test(major) || !/^\d+$/.test(minor)) {
      throw this.errorAt(offset, 'W2D header version must have the form V00.00');
    }
    const supported =
      headerKind === 'W2D' ? major === '06' : major === '00' && ['17', '25', '30', '34', '36', '42', '50', '55'].includes(minor);
    if (!supported) throw dwfErrors.unsupportedW2dVersion(this.resource, version);
    this.sourceFormat = headerKind === 'DWF' ? 'legacy_dwf' : 'w2d';
    this.version = version;
  }

  scanExtendedAscii(start: number): number {
    let position = start;
    let depth = 0;
    let quote: number | null = null;
    let escaped = false;
    let quotedSize = 0;

    for (let byte = this.data[position]; byte !== undefined; byte = this.data[position]) {
      if (quote !== null) {
        position += 1;
        quotedSize += 1;
        if (quotedSize > this.options.maxW2dStringSize) {
          throw dwfErrors.w2dStringLimitExceeded(this.resource, start, this.options.maxW2dStringSize);
        }
        if (escaped) {
          escaped = false;
        } else if (byte === 0x5c) {
          escaped = true;
        } else if (byte === quote) {
          quote = null;
          quotedSize = 0;
        }
        continue;
      }

      switch (byte) {
        case 0x27:
        case 0x22:
          quote = byte;
          quotedSize = 0;
          position += 1;
          break;
        case 0x28:
          depth += 1;
          if (depth > this.options.maxW2dNestingDepth) {
            throw dwfErrors.w2dNestingLimitExceeded(this.resource, start, this.options.maxW2dNestingDepth);
          }
          position += 1;
          break;
        case 0x29:
          if (depth === 0) throw this.errorAt(position, 'unmatched closing parenthesis');
          depth -= 1;
          position += 1;
          if (depth === 0) return position;
          break;
        case 0x7b: {
          // Inside an extended ASCII opcode a brace record is a WHIP! binary Unicode string: '{' + int32 *character* count + UTF-16LE code units + '}'
          // (e.g. `(SourceFilename {...})` written by AutoCAD's DWF ePlot driver). Byte-counted blobs (with or without the brace counted) are accepted
          // as fallbacks.
          const lengthOffset = position + 1;
          const length = this.readU32At(lengthOffset);
          const payloadOffset = lengthOffset + 4;
          const candidates = [length * 2, length, length >= 1 ? length - 1 : null];
          let next: number | null = null;
          for (const payloadLen of candidates) {
            if (payloadLen === null) continue;
            const braceIndex = payloadOffset + payloadLen;
            if (this.data[braceIndex] === 0x7d) {
              next = braceIndex + 1;
              break;
            }
          }
          if (next === null) throw this.errorAt(position, 'invalid embedded binary record length');
          position = next;
          break;
        }
        default:
          position += 1;
      }
    }
    throw this.errorAt(start, 'unterminated extended ASCII record');
  }

  decodeExtendedBinary(start: number): boolean {
    this.position += 1;
    const length = this.readU32();
    const opcode = this.readU16();
    if (length === 0) {
      if (opcode === 0x0010 || opcode === 0x0011 || opcode === 0x0123) {
        this.expandCompressedWrapper(start, opcode);
        return true;
      }
      const name = `0x${hex4(opcode)}`;
      this.complete = false;
      this.pushDiagnostic(
        'W2D_UNSKIPPABLE_EXTENDED_BINARY',
        'error',
        `extended binary opcode ${name} has a zero length and cannot be skipped`,
        'stopped decoding this W2D resource',
        start,
        name
      );
      this.position = this.data.length;
      return false;
    }
    if (length < 3) throw this.errorAt(start, 'extended binary length is smaller than opcode + trailer');
    const end = start + 5 + length;
    if (end > this.data.length) throw this.errorAt(start, 'truncated extended binary record');
    if (this.data[end - 1] !== 0x7d) throw this.errorAt(start, 'extended binary record has no closing brace');
    const payloadEnd = end - 1;
    if (opcode === 0x0001) {
      this.decodeBinaryColorMap(start, payloadEnd);
    } else if ((opcode >= 0x0002 && opcode <= 0x0009) || opcode === 0x000c || opcode === 0x000d) {
      this.decodeBinaryImage(opcode, start, payloadEnd);
    } else if (opcode === 0x013e) {
      this.decodeBinaryEmbeddedFont(start, payloadEnd);
    } else if (opcode === 0x015d || opcode === 0x015e) {
      this.decodeBinaryBlockRef(opcode, start, payloadEnd);
    } else {
      this.position = end;
      this.pushDiagnostic(
        'W2D_UNSUPPORTED_EXTENDED_BINARY',
        'warning',
        `extended binary opcode 0x${hex4(opcode)} is not decoded`,
        'skipped the length-delimited record',
        start,
        `0x${hex4(opcode)}`
      );
      return true;
    }
    this.position = end;
    return true;
  }

  decodeBinaryColorMap(start: number, payloadEnd: number): void {
    const colors = this.readBinaryColorMap(payloadEnd, start);
    this.setColorMap(colors);
    this.requirePayloadEnd(payloadEnd, start, 'ColorMap');
  }

  decodeBinaryImage(opcode: number, start: number, payloadEnd: number): void {
    const format = imageFormatForOpcode(opcode);
    const columns = this.readU16();
    const rows = this.readU16();
    const min = this.readRelativePointI32();
    const max = this.readRelativePointI32();
    const identifier = this.readI32();
    let colorMap: Color[];
    if (opcode === 0x0002 || opcode === 0x0003 || opcode === 0x0005 || opcode === 0x000d) {
      colorMap = this.readBinaryColorMap(payloadEnd, start);
    } else if (opcode === 0x0004) {
      colorMap = this.currentColorMap.map((color) => [...color] as Color);
    } else {
      colorMap = [];
    }
    const declared = this.readI32();
    if (declared < 0) throw this.errorAt(start, 'Image data size cannot be negative');
    const dataSize = declared;
    if (this.position + dataSize !== payloadEnd) {
      throw this.errorAt(
        start,
        `Image declares ${dataSize} data bytes but its wrapper contains ${Math.max(0, payloadEnd - this.position)}`
      );
    }
    const data = this.data.slice(this.position, payloadEnd);
    this.position = payloadEnd;
    this.emit(
      { kind: 'image', image: { format, identifier, columns, rows, min, max, colorMap, data } },
      start,
      payloadEnd + 1 - start,
      `0x${hex4(opcode)}`
    );
  }

  decodeBinaryEmbeddedFont(start: number, payloadEnd: number): void {
    const request = this.readU32();
    const privilege = this.readU8();
    const charset = this.readU8();
    const typefaceName = this.readSizedUtf8(payloadEnd, start, 'typeface name');
    const logfontName = this.readSizedUtf8(payloadEnd, start, 'LOGFONT name');
    const dataSize = this.readBoundedI32Size(payloadEnd, start, 'embedded font data');
    const dataEnd = this.position + dataSize;
    if (dataEnd !== payloadEnd) throw this.errorAt(start, 'embedded font data length does not match its wrapper');
    const data = this.data.slice(this.position, dataEnd);
    this.position = dataEnd;
    this.embeddedFonts.push({
      request,
      privilege,
      charset,
      typefaceName,
      logfontName,
      data,
      source: this.sourceSpan(start, payloadEnd + 1 - start, '0x013E'),
    });
  }

  decodeBinaryBlockRef(opcode: number, start: number, payloadEnd: number): void {
    if (Math.max(0, payloadEnd - this.position) < 2) throw this.errorAt(start, 'BlockRef is missing its format operand');
    const format = this.readU16();
    const payload = this.data.slice(this.position, payloadEnd);
    this.position = payloadEnd;
    this.blockRefs.push({ format: String(format), payload, source: this.sourceSpan(start, payloadEnd + 1 - start, `0x${hex4(opcode)}`) });
  }

  readBinaryColorMap(payloadEnd: number, start: number): Color[] {
    const encoded = this.readU8();
    const count = encoded === 0 ? 256 : encoded;
    const byteCount = count * 4;
    if (this.position + byteCount > payloadEnd) throw this.errorAt(start, 'truncated ColorMap');
    const colors: Color[] = [];
    for (let index = 0; index < count; index += 1) colors.push(this.readExact4());
    return colors;
  }

  readBoundedI32Size(payloadEnd: number, start: number, label: string): number {
    const size = this.readI32();
    if (size < 0) throw this.errorAt(start, `${label} size cannot be negative`);
    if (this.position + size > payloadEnd) throw this.errorAt(start, `truncated ${label}`);
    return size;
  }

  readSizedUtf8(payloadEnd: number, start: number, label: string): string {
    const size = this.readBoundedI32Size(payloadEnd, start, label);
    if (size > this.options.maxW2dStringSize) throw dwfErrors.w2dStringLimitExceeded(this.resource, start, this.options.maxW2dStringSize);
    const end = this.position + size;
    let value: string;
    try {
      value = UTF8_FATAL_DECODER.decode(this.data.subarray(this.position, end));
    } catch {
      throw this.errorAt(start, `${label} is not UTF-8`);
    }
    this.position = end;
    return value;
  }

  requirePayloadEnd(payloadEnd: number, start: number, label: string): void {
    if (this.position !== payloadEnd) {
      throw this.errorAt(start, `${label} leaves ${Math.max(0, payloadEnd - this.position)} unexpected operand bytes`);
    }
  }

  expandCompressedWrapper(start: number, opcode: number): void {
    const location = this.sourceLocation(start) ?? { offset: start, length: 0, decodedOffset: null, compressionDepth: 0 };
    const depth = location.compressionDepth + 1;
    if (depth > this.options.maxW2dCompressionDepth) {
      throw dwfErrors.w2dCompressionDepthLimitExceeded(this.resource, this.options.maxW2dCompressionDepth);
    }

    const compressedStart = this.position;
    if (compressedStart > this.data.length) throw this.errorAt(start, 'compressed-data wrapper has no compressed payload');
    const available = this.data.subarray(compressedStart);
    const revision = (this.version === null ? null : decimalRevision(this.version)) ?? 0;
    let expanded;
    try {
      expanded =
        opcode === 0x0011
          ? expandZlib(available, this.options.maxW2dDecompressedSize)
          : expandLz(available, revision, this.options.maxW2dDecompressedSize);
    } catch (error) {
      if (!(error instanceof W2dExpandError)) throw error;
      if (error.message === 'expanded data exceeds configured limit') {
        throw dwfErrors.w2dDecompressedSizeLimitExceeded(this.resource, this.options.maxW2dDecompressedSize);
      }
      throw this.errorAt(start, error.message);
    }
    const trailer = compressedStart + expanded.consumed;
    if (this.data[trailer] !== 0x7d) throw this.errorAt(start, 'compressed-data stream is not followed by a closing brace');
    const end = trailer + 1;
    const wrapperLength = end - start;
    const resultingSize = this.data.length - wrapperLength + expanded.bytes.length;
    if (resultingSize > this.options.maxW2dDecompressedSize) {
      throw dwfErrors.w2dDecompressedSizeLimitExceeded(this.resource, this.options.maxW2dDecompressedSize);
    }

    const physicalLength = location.compressionDepth === 0 ? wrapperLength : location.length;
    const decodedBase = location.decodedOffset ?? 0;
    const expandedLength = expanded.bytes.length;
    this.replaceSourceRange(start, end, expandedLength, {
      offset: location.offset,
      length: physicalLength,
      decodedOffset: decodedBase,
      compressionDepth: depth,
    });
    const spliced = new Uint8Array(resultingSize);
    spliced.set(this.data.subarray(0, start), 0);
    spliced.set(expanded.bytes, start);
    spliced.set(this.data.subarray(end), start + expandedLength);
    this.data = spliced;
    this.position = start;
    this.compressedBlocks += 1;
  }

  replaceSourceRange(start: number, end: number, replacementLength: number, replacement: SourceLocation): void {
    const replacementEnd = start + replacementLength;
    const updated: SourceSegment[] = [];

    for (const segment of this.sourceSegments) {
      if (segment.end <= start) {
        updated.push(segment);
        continue;
      }
      if (segment.start >= end) {
        const startDistance = segment.start - end;
        const endDistance = segment.end - end;
        updated.push({ ...segment, start: replacementEnd + startDistance, end: replacementEnd + endDistance });
        continue;
      }
      if (segment.start < start) updated.push({ ...segment, end: start });
      if (segment.end > end) {
        updated.push({
          start: replacementEnd,
          end: replacementEnd + (segment.end - end),
          location: advanceSourceLocation(segment.location, Math.max(0, end - segment.start)),
        });
      }
    }

    if (replacementLength > 0) updated.push({ start, end: replacementEnd, location: replacement });
    updated.sort((a, b) => a.start - b.start);
    this.sourceSegments = updated;
  }

  sourceLocation(position: number): SourceLocation | null {
    // partition_point: the first index whose segment starts after `position`
    let low = 0;
    let high = this.sourceSegments.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sourceSegments[middle].start <= position) low = middle + 1;
      else high = middle;
    }
    if (low === 0) return null;
    const segment = this.sourceSegments[low - 1];
    if (position >= segment.end) return null;
    return advanceSourceLocation(segment.location, position - segment.start);
  }

  bumpRecordCount(): void {
    this.recordCount += 1;
    if (this.recordCount > this.options.maxW2dRecords) throw dwfErrors.w2dRecordLimitExceeded(this.resource, this.options.maxW2dRecords);
  }

  pushDiagnostic(code: string, severity: DiagnosticSeverity, message: string, action: string, offset: number, opcode: string | null): void {
    const details = new Map<string, string>();
    if (opcode !== null) details.set('opcode', opcode);
    this.diagnostics.push({ code, severity, message, action, section: null, resource: this.resource, offset, details });
  }

  errorAt(offset: number, context: string): DwfError {
    return dwfErrors.invalidW2d(this.resource, offset, context);
  }

  peek(): number | undefined {
    return this.data[this.position];
  }

  skipWhitespace(): void {
    while (this.peek() !== undefined && isW2dWhitespace(this.peek() as number)) this.position += 1;
  }

  decodeExtendedAscii(start: number, end: number): void {
    const raw = this.data.slice(start, end);
    const name = extendedName(raw);
    if (name === null) throw this.errorAt(start, 'extended ASCII record does not contain an opcode name');
    switch (name) {
      case 'W2D':
      case 'DWF':
        throw this.errorAt(start, 'duplicate W2D/DWF header');
      case 'Layer':
        return this.decodeAsciiLayer(raw, start);
      case 'Color':
        return this.decodeAsciiColor(raw, start);
      case 'ColorMap':
        return this.decodeAsciiColorMap(raw, start);
      case 'LineWeight':
        return this.decodeAsciiLineWeight(raw, start);
      case 'LinePattern':
        return this.decodeAsciiLinePattern(raw, start);
      case 'LineStyle':
        return this.decodeAsciiLineStyle(raw, start);
      case 'FillPattern':
        return this.decodeAsciiFillPattern(raw, start);
      case 'Font':
        return this.decodeAsciiFont(raw, start);
      case 'FontExtension':
        return this.decodeAsciiFontExtension(raw, start);
      case 'Units': {
        const parsed = parseRecord(raw, this.resource, start, this.options);
        this.units = parseUnits(parsed, this.resource, start);
        return;
      }
      case 'Viewport':
        return this.decodeAsciiViewport(raw, start);
      case 'Line':
        return this.decodeAsciiLineRecord(raw, start);
      case 'Polyline':
        return this.decodeAsciiPointRecord(raw, start, false);
      case 'Polygon':
        return this.decodeAsciiPointRecord(raw, start, true);
      case 'Bezier':
        return this.decodeAsciiBezier(raw, start);
      case 'Circle':
        return this.decodeAsciiCircle(raw, start);
      case 'Ellipse':
        return this.decodeAsciiEllipse(raw, start);
      case 'Text':
        return this.decodeAsciiText(raw, start);
      case 'Contour':
        return this.decodeAsciiContour(raw, start);
      case 'Gouraud':
        return this.decodeAsciiGouraud(raw, start, true);
      case 'GourLine':
        return this.decodeAsciiGouraud(raw, start, false);
      case 'Texture':
        return this.decodeAsciiTexture(raw, start);
      case 'Image':
      case 'Group4PNGImage':
        return this.decodeAsciiImage(raw, start, name);
      case 'Embedded_Font':
      case 'EmbeddedFont':
        return this.decodeAsciiEmbeddedFont(raw, start, name);
      case 'BlockRef':
        return this.decodeAsciiBlockRef(raw, start);
      case 'EndOfDWF':
        this.endOfDwfSeen = true;
        return;
      case 'Encryption':
      case 'Psswd':
      case 'Password':
      case 'SignData':
        this.complete = false;
        this.pushDiagnostic(
          'W2D_RESTRICTED_CONTENT',
          'error',
          `${name} content is detected but is not supported`,
          'marked this W2D resource incomplete',
          start,
          `(${name}`
        );
        return;
      default:
        if (isInformationalExtendedOpcode(name)) return;
        this.pushDiagnostic(
          'W2D_UNKNOWN_EXTENDED_ASCII',
          'warning',
          `unknown extended ASCII opcode (${name} ...)`,
          'skipped the balanced record',
          start,
          `(${name}`
        );
    }
  }

  decodeAsciiLayer(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Layer', this.resource, start);
    const parsedNumber = requiredI64(values[1], this.resource, start, 'Layer number');
    if (parsedNumber < -(2 ** 31) || parsedNumber >= 2 ** 31) throw this.errorAt(start, 'Layer number is outside the 32-bit range');
    const number = parsedNumber;
    const name = nodeText(values[2]);
    let layer: W2dLayer;
    if (name !== undefined) {
      layer = { number, name };
      this.layerDefinitions.set(number, { ...layer });
    } else {
      const known = this.layerDefinitions.get(number);
      layer = known ? { ...known } : { number, name: null };
    }
    this.rendition.layer = layer;
  }

  decodeAsciiColor(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Color', this.resource, start);
    const channels = values.slice(1).map((value) => requiredU8(value, this.resource, start, 'Color channel'));
    if (channels.length !== 4) throw this.errorAt(start, `Color requires four channels, got ${channels.length}`);
    this.rendition.color = [channels[0], channels[1], channels[2], channels[3]];
    this.rendition.colorIndex = null;
  }

  decodeAsciiColorMap(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'ColorMap', this.resource, start);
    const count = requiredUsize(values[1], this.resource, start, 'ColorMap count');
    if (count < 1 || count > 256) throw this.errorAt(start, 'ColorMap count must be between 1 and 256');
    const channels = collectI64(values.slice(2), this.resource, start);
    if (channels.length !== count * 4) {
      throw this.errorAt(start, `ColorMap declares ${count} colors but contains ${channels.length} channels`);
    }
    const colors: Color[] = [];
    for (let index = 0; index < count; index += 1) {
      const entry = channels.slice(4 * index, 4 * index + 4);
      for (const channel of entry) {
        if (channel < 0 || channel > 255) throw this.errorAt(start, 'ColorMap channel is outside the byte range');
      }
      colors.push([entry[0], entry[1], entry[2], entry[3]]);
    }
    this.setColorMap(colors);
  }

  setColorMap(colors: Color[]): void {
    this.currentColorMap = colors.map((color) => [...color] as Color);
    this.colorMaps.push(colors);
    if (this.rendition.colorIndex !== null) {
      const entry = this.currentColorMap[this.rendition.colorIndex];
      this.rendition.color = entry === undefined ? null : [...entry];
    }
  }

  resolveIndexedColor(): void {
    const index = this.rendition.colorIndex;
    const entry = index === null ? undefined : this.currentColorMap[index];
    this.rendition.color = entry === undefined ? null : [...entry];
  }

  decodeAsciiLineWeight(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'LineWeight', this.resource, start);
    this.rendition.line.weight = requiredI32(values[1], this.resource, start, 'LineWeight');
  }

  decodeAsciiLinePattern(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'LinePattern', this.resource, start);
    this.rendition.line.pattern = requiredText(values[1], this.resource, start, 'LinePattern');
  }

  decodeAsciiLineStyle(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'LineStyle', this.resource, start);
    for (const child of values.slice(1)) {
      const option = nodeList(child);
      if (option === undefined) continue;
      const name = nodeText(option[0]);
      if (name === undefined) continue;
      const value = nodeText(option[1]);
      const line = this.rendition.line;
      switch (name) {
        case 'AdaptPatterns':
          line.adaptPatterns = value === undefined ? null : parseBool(value);
          break;
        case 'LinePatternScale':
          line.patternScale = value === undefined ? null : parseF64(value);
          break;
        case 'LineStartCap':
          line.lineStartCap = value ?? null;
          break;
        case 'LineEndCap':
          line.lineEndCap = value ?? null;
          break;
        case 'DashStartCap':
          line.dashStartCap = value ?? null;
          break;
        case 'DashEndCap':
          line.dashEndCap = value ?? null;
          break;
        case 'LineJoin':
          line.lineJoin = value ?? null;
          break;
        case 'MiterAngle':
          line.miterAngle = value === undefined ? null : parseSigned(value, 32);
          break;
        case 'MiterLength':
          line.miterLength = value === undefined ? null : parseSigned(value, 32);
          break;
        default:
          break;
      }
    }
  }

  decodeAsciiFillPattern(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'FillPattern', this.resource, start);
    this.rendition.fillPattern = nodeText(values[1]) ?? null;
  }

  decodeAsciiFont(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Font', this.resource, start);
    const font = this.rendition.font;
    for (const child of values.slice(1)) {
      const option = nodeList(child);
      if (option === undefined) continue;
      const name = nodeText(option[0]);
      if (name === undefined) continue;
      const value = nodeText(option[1]);
      const unsigned = (bits: 8 | 16 | 32): number | null => (value === undefined ? null : parseUnsigned(value, bits));
      switch (name) {
        case 'Name':
          font.name = value ?? null;
          break;
        case 'Charset':
          font.charset = unsigned(8);
          break;
        case 'Pitch':
          font.pitch = unsigned(8);
          break;
        case 'Family':
          font.family = unsigned(8);
          break;
        case 'Style': {
          const flags = option.slice(1).map(nodeText).filter((text): text is string => text !== undefined);
          font.bold = flags.includes('bold');
          font.italic = flags.includes('italic');
          font.underlined = flags.includes('underlined');
          break;
        }
        case 'Height':
          font.height = value === undefined ? null : parseSigned(value, 32);
          break;
        case 'Rotation':
          font.rotation = unsigned(16);
          break;
        case 'Widthscale':
          font.widthScale = unsigned(16);
          break;
        case 'Spacing':
          font.spacing = unsigned(16);
          break;
        case 'Oblique':
          font.oblique = unsigned(16);
          break;
        case 'Flags':
          font.flags = unsigned(32);
          break;
        default:
          break;
      }
    }
  }

  decodeAsciiFontExtension(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'FontExtension', this.resource, start);
    const name = nodeText(values[1]);
    if (name !== undefined) this.rendition.font.name = name;
    this.rendition.font.canonicalName = nodeText(values[2]) ?? null;
  }

  decodeAsciiViewport(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Viewport', this.resource, start);
    const name = nodeText(values[1]) ?? '';
    let contours: W2dPoint[][] = [];
    let units: W2dUnits | null = null;
    for (const child of values.slice(2)) {
      const childValues = nodeList(child);
      if (childValues === undefined) continue;
      const kind = nodeText(childValues[0]);
      if (kind === 'Contour') contours = parseContours(child, this.resource, start, this.options);
      else if (kind === 'Units') units = parseUnits(child, this.resource, start);
    }
    const viewportPoints = contours.reduce((sum, contour) => sum + contour.length, 0);
    this.accountPoints(viewportPoints);
    this.rendition.viewport = name;
    this.viewports.push({ name, contours, units });
  }

  decodeAsciiLineRecord(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Line', this.resource, start);
    const points = parsePointsFromNodes(values.slice(1), this.resource, start);
    if (points.length !== 2) throw this.errorAt(start, 'Line requires exactly two points');
    this.emit({ kind: 'line', start: points[0], end: points[1] }, start, raw.length, '(Line');
  }

  decodeAsciiPointRecord(raw: Uint8Array, start: number, polygon: boolean): void {
    const expected = polygon ? 'Polygon' : 'Polyline';
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, expected, this.resource, start);
    const count = requiredUsize(values[1], this.resource, start, 'point count');
    this.checkEntityPoints(count, start);
    const points = parsePointsFromNodes(values.slice(2), this.resource, start);
    if (points.length !== count) throw this.errorAt(start, `${expected} declares ${count} points but contains ${points.length}`);
    this.emit(polygon ? { kind: 'polygon', points } : { kind: 'polyline', points }, start, raw.length, `(${expected}`);
  }

  decodeAsciiBezier(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Bezier', this.resource, start);
    const curveCount = requiredUsize(values[1], this.resource, start, 'Bezier count');
    const pointCount = curveCount * 3 + 1;
    if (!Number.isSafeInteger(pointCount)) throw this.errorAt(start, 'Bezier point count overflow');
    this.checkEntityPoints(pointCount, start);
    const points = parsePointsFromNodes(values.slice(2), this.resource, start);
    if (points.length !== pointCount) {
      throw this.errorAt(start, `Bezier declares ${curveCount} curves (${pointCount} points) but contains ${points.length} points`);
    }
    this.emit({ kind: 'poly_bezier', points }, start, raw.length, '(Bezier');
  }

  decodeAsciiCircle(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Circle', this.resource, start);
    const numbers = collectI64(values.slice(1), this.resource, start);
    if (numbers.length !== 3 && numbers.length !== 5) throw this.errorAt(start, 'Circle requires 3 or 5 integer operands');
    const radius = numbers[2];
    if (radius < 0) throw this.errorAt(start, 'Circle radius cannot be negative');
    let startAngle: number;
    let endAngle: number;
    if (numbers.length === 5) {
      startAngle = angle(numbers[3], this.resource, start);
      endAngle = angle(numbers[4], this.resource, start);
    } else {
      startAngle = 0;
      endAngle = 65_536;
    }
    this.emit({ kind: 'circle', center: { x: numbers[0], y: numbers[1] }, radius, startAngle, endAngle }, start, raw.length, '(Circle');
  }

  decodeAsciiEllipse(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Ellipse', this.resource, start);
    const numbers = collectI64(values.slice(1), this.resource, start);
    if (numbers.length !== 7) throw this.errorAt(start, 'Ellipse requires seven integer operands');
    if (numbers[2] < 0 || numbers[3] < 0) throw this.errorAt(start, 'Ellipse axes cannot be negative');
    this.emit(
      {
        kind: 'ellipse',
        center: { x: numbers[0], y: numbers[1] },
        major: numbers[2],
        minor: numbers[3],
        startAngle: angle(numbers[4], this.resource, start),
        endAngle: angle(numbers[5], this.resource, start),
        tilt: angle(numbers[6], this.resource, start),
      },
      start,
      raw.length,
      '(Ellipse'
    );
  }

  decodeAsciiText(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Text', this.resource, start);
    const x = requiredI64(values[1], this.resource, start, 'Text x');
    const y = requiredI64(values[2], this.resource, start, 'Text y');
    const text = requiredText(values[3], this.resource, start, 'Text string');
    let bounds: [W2dPoint, W2dPoint, W2dPoint, W2dPoint] | null = null;
    for (const child of values.slice(4)) {
      const option = nodeList(child);
      if (option === undefined) continue;
      if (nodeText(option[0]) === 'Bounds') {
        const points = parsePointsFromNodes(option.slice(1), this.resource, start);
        if (points.length !== 4) throw this.errorAt(start, `Text Bounds requires four points, got ${points.length}`);
        bounds = [points[0], points[1], points[2], points[3]];
      }
    }
    this.emit({ kind: 'text', position: { x, y }, text, bounds }, start, raw.length, '(Text');
  }

  decodeAsciiContour(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const contours = parseContours(parsed, this.resource, start, this.options);
    this.emit({ kind: 'contour_set', contours }, start, raw.length, '(Contour');
  }

  decodeAsciiGouraud(raw: Uint8Array, start: number, polytriangle: boolean): void {
    const name = polytriangle ? 'Gouraud' : 'GourLine';
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, name, this.resource, start);
    const declared = requiredUsize(values[1], this.resource, start, 'Gouraud count');
    const pointCount = polytriangle ? declared + 2 : declared;
    this.checkEntityPoints(pointCount, start);
    const operands = collectI64(values.slice(2), this.resource, start);
    if (operands.length !== pointCount * 6) {
      throw this.errorAt(start, `${name} requires ${pointCount} point/color tuples but contains ${operands.length} scalar operands`);
    }
    const points: W2dColoredPoint[] = [];
    for (let index = 0; index < operands.length; index += 6) {
      points.push({
        point: { x: operands[index], y: operands[index + 1] },
        color: [
          colorChannel(operands[index + 2], this.resource, start),
          colorChannel(operands[index + 3], this.resource, start),
          colorChannel(operands[index + 4], this.resource, start),
          colorChannel(operands[index + 5], this.resource, start),
        ],
      });
    }
    this.emit(polytriangle ? { kind: 'gouraud_polytriangle', points } : { kind: 'gouraud_polyline', points }, start, raw.length, `(${name}`);
  }

  decodeAsciiTexture(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'Texture', this.resource, start);
    const count = requiredUsize(values[1], this.resource, start, 'Texture count');
    this.checkEntityPoints(count, start);
    const points = parsePointsFromNodes(values.slice(2), this.resource, start);
    if (points.length !== count) throw this.errorAt(start, `Texture declares ${count} points but contains ${points.length}`);
    this.emit({ kind: 'textured_polytriangle', points }, start, raw.length, '(Texture');
  }

  decodeAsciiImage(raw: Uint8Array, start: number, name: string): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, name, this.resource, start);
    const format = requiredText(values[1], this.resource, start, 'Image format');
    const identifier = requiredI32(values[2], this.resource, start, 'Image identifier');
    const columns = requiredU16(values[3], this.resource, start, 'Image columns');
    const rows = requiredU16(values[4], this.resource, start, 'Image rows');
    const min = { x: requiredI64(values[5], this.resource, start, 'Image minimum x'), y: requiredI64(values[6], this.resource, start, 'Image minimum y') };
    const max = { x: requiredI64(values[7], this.resource, start, 'Image maximum x'), y: requiredI64(values[8], this.resource, start, 'Image maximum y') };
    let colorMap: Color[] = [];
    let data: Uint8Array | null = null;
    for (const child of values.slice(9)) {
      const items = nodeList(child);
      if (items === undefined) continue;
      if (nodeText(items[0]) === 'ColorMap' || nodeText(items[0]) === 'Colormap') {
        colorMap = parseAsciiColorMapNodes(items, this.resource, start);
      } else if (items[0] !== undefined) {
        const size = requiredUsize(items[0], this.resource, start, 'Image data size');
        const bytes = parseHexBytes(items.slice(1), this.resource, start);
        if (bytes.length !== size) throw this.errorAt(start, `Image declares ${size} data bytes but contains ${bytes.length}`);
        data = bytes;
      }
    }
    if (data === null) throw this.errorAt(start, 'Image data operand is missing');
    if (colorMap.length === 0 && normalizeImageFormat(format) === 'indexed') colorMap = this.currentColorMap.map((color) => [...color] as Color);
    this.emit(
      { kind: 'image', image: { format: normalizeImageFormat(format), identifier, columns, rows, min, max, colorMap, data } },
      start,
      raw.length,
      `(${name}`
    );
  }

  decodeAsciiEmbeddedFont(raw: Uint8Array, start: number, name: string): void {
    const cursor = { position: 1 };
    const opcode = this.readEmbeddedAsciiToken(raw, cursor, start, 'opcode');
    if (Buffer.from(opcode).toString('latin1') !== name) throw this.errorAt(start, 'embedded font opcode name does not match');
    const requestValue = this.readEmbeddedAsciiUint(raw, cursor, start, 'font request');
    if (requestValue > 0xffffffff) throw this.errorAt(start, 'font request is outside the 32-bit range');
    const request = requestValue;
    const privilegeValue = this.readEmbeddedAsciiUint(raw, cursor, start, 'font privilege');
    if (privilegeValue > 255) throw this.errorAt(start, 'font privilege is outside the byte range');
    const privilege = privilegeValue;
    const charsetValue = this.readEmbeddedAsciiUint(raw, cursor, start, 'font charset');
    if (charsetValue > 255) throw this.errorAt(start, 'font charset is outside the byte range');
    const charset = charsetValue;
    const typefaceSize = this.readEmbeddedAsciiUint(raw, cursor, start, 'typeface size');
    const typefaceName = this.readEmbeddedAsciiString(raw, cursor, start, typefaceSize, 'typeface name');
    const logfontSize = this.readEmbeddedAsciiUint(raw, cursor, start, 'LOGFONT size');
    const logfontName = this.readEmbeddedAsciiString(raw, cursor, start, logfontSize, 'LOGFONT name');
    const data = this.readEmbeddedAsciiData(raw, cursor, start);
    this.embeddedFonts.push({ request, privilege, charset, typefaceName, logfontName, data, source: this.sourceSpan(start, raw.length, `(${name}`) });
  }

  readEmbeddedAsciiToken(raw: Uint8Array, cursor: { position: number }, start: number, label: string): Uint8Array {
    while (raw[cursor.position] !== undefined && isW2dWhitespace(raw[cursor.position])) cursor.position += 1;
    const tokenStart = cursor.position;
    while (raw[cursor.position] !== undefined && !isW2dWhitespace(raw[cursor.position]) && raw[cursor.position] !== 0x28 && raw[cursor.position] !== 0x29) {
      cursor.position += 1;
    }
    if (tokenStart === cursor.position) throw this.errorAt(start + cursor.position, `missing ${label}`);
    return raw.subarray(tokenStart, cursor.position);
  }

  readEmbeddedAsciiUint(raw: Uint8Array, cursor: { position: number }, start: number, label: string): number {
    const token = this.readEmbeddedAsciiToken(raw, cursor, start, label);
    const text = Buffer.from(token).toString('latin1');
    const valid = /^\+?\d+$/.test(text) && token.every((byte) => byte < 0x80);
    const value = valid ? Number(text) : Number.NaN;
    if (!valid || !Number.isSafeInteger(value)) throw this.errorAt(start, `${label} must be an unsigned integer`);
    return value;
  }

  readEmbeddedAsciiString(raw: Uint8Array, cursor: { position: number }, start: number, size: number, label: string): string {
    if (size > this.options.maxW2dStringSize) throw dwfErrors.w2dStringLimitExceeded(this.resource, start, this.options.maxW2dStringSize);
    while (raw[cursor.position] !== undefined && isW2dWhitespace(raw[cursor.position])) cursor.position += 1;
    const end = cursor.position + size;
    if (end > raw.length) throw this.errorAt(start, `truncated ${label}`);
    let value: string;
    try {
      value = UTF8_FATAL_DECODER.decode(raw.subarray(cursor.position, end));
    } catch {
      throw this.errorAt(start, `${label} is not UTF-8`);
    }
    cursor.position = end;
    return value;
  }

  readEmbeddedAsciiData(raw: Uint8Array, cursor: { position: number }, start: number): Uint8Array {
    while (raw[cursor.position] !== undefined && isW2dWhitespace(raw[cursor.position])) cursor.position += 1;
    if (raw[cursor.position] !== 0x28) throw this.errorAt(start, 'embedded font data operand is missing');
    cursor.position += 1;
    const dataSize = this.readEmbeddedAsciiUint(raw, cursor, start, 'font data size');
    const hexSize = dataSize * 2;
    if (!Number.isSafeInteger(hexSize)) throw this.errorAt(start, 'font data size overflow');
    const nibbles: number[] = [];
    for (;;) {
      const byte = raw[cursor.position];
      if (byte === undefined) throw this.errorAt(start, 'unterminated embedded font data');
      cursor.position += 1;
      if (isW2dWhitespace(byte)) continue;
      if (byte === 0x29) break;
      const nibble = hexNibble(byte);
      if (nibble === null) throw this.errorAt(start, 'embedded font data is not hexadecimal');
      nibbles.push(nibble);
      if (nibbles.length > hexSize) throw this.errorAt(start, 'embedded font data length exceeds its declaration');
    }
    if (nibbles.length !== hexSize) throw this.errorAt(start, 'embedded font data length does not match its declaration');
    while (raw[cursor.position] !== undefined && isW2dWhitespace(raw[cursor.position])) cursor.position += 1;
    if (raw[cursor.position] !== 0x29 || cursor.position + 1 !== raw.length) throw this.errorAt(start, 'invalid embedded font record terminator');
    cursor.position += 1;
    const output = new Uint8Array(nibbles.length / 2);
    for (let index = 0; index < output.length; index += 1) output[index] = (nibbles[2 * index] << 4) | nibbles[2 * index + 1];
    return output;
  }

  decodeAsciiBlockRef(raw: Uint8Array, start: number): void {
    const parsed = parseRecord(raw, this.resource, start, this.options);
    const values = rootValues(parsed, 'BlockRef', this.resource, start);
    const format = nodeText(values[1]) ?? '';
    this.blockRefs.push({ format, payload: Uint8Array.from(raw), source: this.sourceSpan(start, raw.length, '(BlockRef') });
  }

  decodeSingleByte(opcode: number, start: number): void {
    switch (opcode) {
      case 0x56: // V
        this.rendition.visibility = true;
        return;
      case 0x76: // v
        this.rendition.visibility = false;
        return;
      case 0x46: // F
        this.rendition.fill = true;
        return;
      case 0x66: // f
        this.rendition.fill = false;
        return;
      case 0x03: {
        const color: Color = [this.readU8(), this.readU8(), this.readU8(), this.readU8()];
        if (this.revision() < COLOR_RGBA_REVISION) [color[0], color[2]] = [color[2], color[0]];
        this.rendition.color = color;
        this.rendition.colorIndex = null;
        return;
      }
      case 0x43: {
        // C
        const index = this.readAsciiI64();
        if (index < 0 || index > U16_MAX) throw this.errorAt(start, 'indexed color is outside the 16-bit range');
        this.rendition.colorIndex = index;
        this.resolveIndexedColor();
        return;
      }
      case 0x63: // c
        this.rendition.colorIndex = this.readU8();
        this.resolveIndexedColor();
        return;
      case 0x06:
        this.decodeBinaryFont(start);
        return;
      case 0x17:
        this.rendition.line.weight = this.readI32();
        return;
      case 0xac: {
        const number = this.readCount();
        if (number >= 2 ** 31) throw this.errorAt(start, 'Layer number exceeds 32-bit range');
        const known = this.layerDefinitions.get(number);
        this.rendition.layer = known ? { ...known } : { number, name: null };
        return;
      }
      case 0xcc: {
        const pattern = this.readCount();
        this.rendition.line.pattern = linePatternName(pattern);
        return;
      }
      case 0x4f: // O
        this.currentPoint = { x: this.readI32(), y: this.readI32() };
        return;
      case 0x0c: {
        const points = this.readRelativePointsI16(2, start);
        this.emit({ kind: 'line', start: points[0], end: points[1] }, start, this.position - start, '0x0C');
        return;
      }
      case 0x6c: {
        // l
        const points = this.readRelativePointsI32(2, start);
        this.emit({ kind: 'line', start: points[0], end: points[1] }, start, this.position - start, 'l');
        return;
      }
      case 0x8c: {
        const count = this.readCount();
        const pointCount = count * 2;
        const points = this.readRelativePointsI16(pointCount, start);
        for (let index = 0; index + 1 < points.length; index += 2) {
          this.emit({ kind: 'line', start: points[index], end: points[index + 1] }, start, this.position - start, '0x8C');
        }
        return;
      }
      case 0x4c: {
        // L
        const first = this.readAsciiPoint();
        const second = this.readAsciiPoint();
        this.emit({ kind: 'line', start: first, end: second }, start, this.position - start, 'L');
        return;
      }
      case 0x10:
      case 0x14: {
        const count = this.readCount();
        const points = this.readRelativePointsI16(count, start);
        const geometry: W2dGeometry =
          opcode === 0x14 ? { kind: 'polytriangle', points } : this.rendition.fill ? { kind: 'polygon', points } : { kind: 'polyline', points };
        this.emit(geometry, start, this.position - start, opcode === 0x14 ? '0x14' : '0x10');
        return;
      }
      case 0x70: // p
      case 0x74: {
        // t
        const count = this.readCount();
        const points = this.readRelativePointsI32(count, start);
        const geometry: W2dGeometry =
          opcode === 0x74 ? { kind: 'polytriangle', points } : this.rendition.fill ? { kind: 'polygon', points } : { kind: 'polyline', points };
        this.emit(geometry, start, this.position - start, opcode === 0x74 ? 't' : 'p');
        return;
      }
      case 0x50: // P
      case 0x54: {
        // T
        const count = this.readAsciiUsize(start);
        this.checkEntityPoints(count, start);
        const points: W2dPoint[] = [];
        for (let index = 0; index < count; index += 1) points.push(this.readAsciiPoint());
        const geometry: W2dGeometry =
          opcode === 0x54 ? { kind: 'polytriangle', points } : this.rendition.fill ? { kind: 'polygon', points } : { kind: 'polyline', points };
        this.emit(geometry, start, this.position - start, opcode === 0x54 ? 'T' : 'P');
        return;
      }
      case 0x62: // b
      case 0x02: {
        const curveCount = this.readCount();
        const pointCount = curveCount * 3 + 1;
        const points = opcode === 0x62 ? this.readRelativePointsI32(pointCount, start) : this.readRelativePointsI16(pointCount, start);
        this.emit({ kind: 'poly_bezier', points }, start, this.position - start, opcode === 0x62 ? 'b' : '0x02');
        return;
      }
      case 0x42: // B
        throw dwfErrors.unsupportedW2dOpcode(this.resource, start, 'B');
      case 0x12: {
        const center = this.readRelativePointI16();
        const radius = this.readU16();
        this.emit({ kind: 'circle', center, radius, startAngle: 0, endAngle: 65_536 }, start, this.position - start, '0x12');
        return;
      }
      case 0x72: {
        // r
        const center = this.readRelativePointI32();
        const radius = this.readU32();
        this.emit({ kind: 'circle', center, radius, startAngle: 0, endAngle: 65_536 }, start, this.position - start, 'r');
        return;
      }
      case 0x92: {
        const center = this.readRelativePointI32();
        const radius = this.readU32();
        const startAngle = this.readU16();
        const endAngle = this.readU16();
        this.emit({ kind: 'circle', center, radius, startAngle, endAngle }, start, this.position - start, '0x92');
        return;
      }
      case 0x52: {
        // R
        const center = this.readAsciiPoint();
        const radius = this.readAsciiI64();
        if (radius < 0) throw this.errorAt(start, 'Circle radius cannot be negative');
        this.emit({ kind: 'circle', center, radius, startAngle: 0, endAngle: 65_536 }, start, this.position - start, 'R');
        return;
      }
      case 0x65: {
        // e
        const center = this.readRelativePointI32();
        const major = this.readU32();
        const minor = this.readU32();
        const startAngle = this.readU16();
        const endAngle = this.readU16();
        const tilt = this.readU16();
        this.emit({ kind: 'ellipse', center, major, minor, startAngle, endAngle, tilt }, start, this.position - start, 'e');
        return;
      }
      case 0x45: {
        // E
        const center = this.readAsciiPoint();
        const axes = this.readAsciiPoint();
        if (axes.x < 0 || axes.y < 0) throw this.errorAt(start, 'Ellipse axes cannot be negative');
        this.emit({ kind: 'ellipse', center, major: axes.x, minor: axes.y, startAngle: 0, endAngle: 65_536, tilt: 0 }, start, this.position - start, 'E');
        return;
      }
      case 0x78: // x
        if (this.revision() < TEXT_ATTRIBUTES_REMOVED_REVISION) {
          this.decodeObsoleteAsciiText(start);
          return;
        }
        {
          const position = this.readRelativePointI32();
          const text = this.readW2dString(start);
          this.emit({ kind: 'text', position, text, bounds: null }, start, this.position - start, 'x');
        }
        return;
      case 0x18:
        if (this.revision() < TEXT_ATTRIBUTES_REMOVED_REVISION) this.decodeObsoleteBinaryText(start);
        else this.decodeAdvancedBinaryText(start);
        return;
      case 0x07:
      case 0x67: // g
        this.decodeBinaryGouraud(opcode, start, true);
        return;
      case 0x11:
      case 0x71: // q
        this.decodeBinaryGouraud(opcode, start, false);
        return;
      case 0x0b:
      case 0x6b: // k
        this.decodeBinaryContour(opcode, start);
        return;
      case 0x4d: // M
        this.skipAsciiPointSet('M', start);
        return;
      case 0x6d: // m
      case 0x8d:
        this.skipBinaryPointSet(opcode, start);
        return;
      case 0x47: // G
      case 0x53: // S
        this.readAsciiI64();
        return;
      case 0x73: // s
        this.readU32();
        return;
      case 0x87:
        this.readU16();
        return;
      case 0x4e: // N
        this.readU32();
        return;
      case 0x6e: // n
        this.readI16();
        return;
      case 0x0e:
        return;
      default:
        throw dwfErrors.unsupportedW2dOpcode(this.resource, start, printableOpcode(opcode));
    }
  }

  /**
   * Set Font before W2D 00.31: a counted ASCII name, one style byte (bold 0x01, italic 0x02), then 32-bit charset and pitch/family words. There is no field
   * mask; height and the other metrics come with each text.
   */
  decodeLegacyBinaryFont(start: number): void {
    const length = this.readCount();
    this.checkStringSize(length, start);
    const name = this.readAsciiBytes(length, start);
    this.rendition.font.name = UTF8_LOSSY_DECODER.decode(name);
    const style = this.readU8();
    this.rendition.font.bold = (style & 0x01) !== 0;
    this.rendition.font.italic = (style & 0x02) !== 0;
    const charset = this.readI32();
    this.rendition.font.charset = charset >= 0 && charset <= 255 ? charset : null;
    const pitchAndFamily = this.readI32();
    this.rendition.font.pitch = pitchAndFamily & 0x0f;
    this.rendition.font.family = pitchAndFamily & 0xf0;
  }

  /** Draw Text (0x18) before W2D 00.32: a 16-bit rotation and a 32-bit height that replace the current font's, a relative 32-bit position and a counted UTF-16 string. */
  decodeObsoleteBinaryText(start: number): void {
    const rotation = this.readU16();
    const height = this.readI32();
    this.rendition.font.rotation = rotation;
    this.rendition.font.height = height;
    const position = this.readRelativePointI32();
    const text = this.readObsoleteUtf16String(start);
    this.emit({ kind: 'text', position, text, bounds: null }, start, this.position - start, '0x18');
  }

  /**
   * Draw Text ('x') before W2D 00.32: the font's width scale, spacing, flags and oblique angle, the overscore and underscore position vectors, rotation and
   * height, a relative 32-bit position, four bounding-box deltas and a counted UTF-16 string.
   */
  decodeObsoleteAsciiText(start: number): void {
    const widthScale = this.readU16();
    const spacing = this.readU16();
    const flags = this.readU32();
    const oblique = this.readU16();
    this.skipCountVector(start);
    this.skipCountVector(start);
    const rotation = this.readU16();
    const height = this.readI32();
    const font = this.rendition.font;
    font.widthScale = widthScale;
    font.spacing = spacing;
    font.flags = flags;
    font.oblique = oblique;
    font.rotation = rotation;
    font.height = height;
    const position = this.readRelativePointI32();
    const delta: number[] = [];
    for (let index = 0; index < 8; index += 1) delta.push(this.readI32());
    // The deltas chain the corners: the first corner hangs off the position, the second and third off the previous corner, the fourth off the first.
    const first = { x: position.x + delta[4], y: position.y + delta[6] };
    const second = { x: first.x + delta[7], y: first.y + delta[5] };
    const third = { x: second.x + delta[2], y: second.y + delta[3] };
    const fourth = { x: first.x + delta[0], y: first.y + delta[1] };
    const text = this.readObsoleteUtf16String(start);
    this.emit({ kind: 'text', position, text, bounds: [first, second, third, fourth] }, start, this.position - start, 'x');
  }

  /** A counted string of 16-bit code units, as the pre-00.32 text opcodes store it. */
  readObsoleteUtf16String(start: number): string {
    const count = this.readCount();
    this.checkStringSize(count, start);
    const units = new Uint16Array(count);
    for (let index = 0; index < count; index += 1) units[index] = this.readU16();
    return utf16Lossy(units);
  }

  readAsciiBytes(length: number, start: number): Uint8Array {
    const end = this.position + length;
    if (end > this.data.length) throw this.errorAt(start, 'truncated counted string');
    const bytes = this.data.slice(this.position, end);
    this.position = end;
    return bytes;
  }

  decodeBinaryFont(start: number): void {
    if (this.revision() < FONT_FIELD_MASK_REVISION) {
      this.decodeLegacyBinaryFont(start);
      return;
    }
    const fields = this.readU16();
    const font = this.rendition.font;
    if ((fields & 0x0001) !== 0) font.name = this.readW2dString(start);
    if ((fields & 0x0002) !== 0) font.charset = this.readU8();
    if ((fields & 0x0004) !== 0) font.pitch = this.readU8();
    if ((fields & 0x0008) !== 0) font.family = this.readU8();
    if ((fields & 0x0010) !== 0) {
      const style = this.readU8();
      font.bold = (style & 0x01) !== 0;
      font.italic = (style & 0x02) !== 0;
      font.underlined = (style & 0x04) !== 0;
    }
    if ((fields & 0x0020) !== 0) font.height = this.readI32();
    if ((fields & 0x0040) !== 0) font.rotation = this.readU16();
    if ((fields & 0x0080) !== 0) font.widthScale = this.readU16();
    if ((fields & 0x0100) !== 0) font.spacing = this.readU16();
    if ((fields & 0x0200) !== 0) font.oblique = this.readU16();
    if ((fields & 0x0400) !== 0) font.flags = this.readU32();
  }

  decodeAdvancedBinaryText(start: number): void {
    const position = this.readRelativePointI32();
    const text = this.readW2dString(start);
    this.skipCountVector(start);
    this.skipCountVector(start);
    const bounds: W2dPoint[] = [];
    for (let index = 0; index < 4; index += 1) bounds.push(this.readRelativePointI32());
    // The trailing reserved option vector is absent before W2D 00.55: AutoCAD LT 2002 (00.50) and 00.42 streams go straight to the next opcode after the
    // four bounds points.
    if (this.revision() >= TEXT_RESERVED_OPTION_REVISION) this.skipCountVector(start);
    this.emit({ kind: 'text', position, text, bounds: [bounds[0], bounds[1], bounds[2], bounds[3]] }, start, this.position - start, '0x18');
  }

  skipCountVector(start: number): void {
    const encodedCount = this.readCount();
    if (encodedCount < 1) throw this.errorAt(start, 'text option count cannot be zero');
    const count = encodedCount - 1;
    for (let index = 0; index < count; index += 1) {
      const value = this.readCount();
      if (value === 0) throw this.errorAt(start, 'text option position cannot be zero');
    }
  }

  decodeBinaryGouraud(opcode: number, start: number, polytriangle: boolean): void {
    // The binary count is the number of vertices actually stored (AutoCAD writes `07 03` followed by three colored vertices), not the triangle count + 2
    // described for the ASCII form.
    const pointCount = this.readCount();
    this.checkEntityPoints(pointCount, start);
    const points: W2dColoredPoint[] = [];
    for (let index = 0; index < pointCount; index += 1) {
      const point = opcode === 0x07 || opcode === 0x11 ? this.readRelativePointI16() : this.readRelativePointI32();
      points.push({ point, color: this.readExact4() });
    }
    const geometry: W2dGeometry = polytriangle ? { kind: 'gouraud_polytriangle', points } : { kind: 'gouraud_polyline', points };
    this.emit(geometry, start, this.position - start, printableOpcode(opcode));
  }

  decodeBinaryContour(opcode: number, start: number): void {
    const contourCount = this.readCount();
    this.checkEntityPoints(contourCount, start);
    const counts: number[] = [];
    let total = 0;
    for (let index = 0; index < contourCount; index += 1) {
      const count = this.readCount();
      counts.push(count);
      total += count;
    }
    this.checkEntityPoints(total, start);
    const points = opcode === 0x0b ? this.readRelativePointsI16(total, start) : this.readRelativePointsI32(total, start);
    let at = 0;
    const contours = counts.map((count) => {
      const contour = points.slice(at, at + count);
      at += count;
      return contour;
    });
    this.emit({ kind: 'contour_set', contours }, start, this.position - start, printableOpcode(opcode));
  }

  /** `M` draw-polymarker (ASCII): a marker glyph at each absolute point. */
  skipAsciiPointSet(opcode: string, start: number): void {
    const count = this.readAsciiUsize(start);
    this.checkEntityPoints(count, start);
    const points: W2dPoint[] = [];
    for (let index = 0; index < count; index += 1) points.push(this.readAsciiPoint());
    if (points.length === 0) return;
    this.emit({ kind: 'polymarker', points }, start, this.position - start, opcode);
  }

  /** `m` (32-bit) / `0x8D` (16-bit relative) draw-polymarker: markers at each point, updating the current point like the other relative drawables. */
  skipBinaryPointSet(opcode: number, start: number): void {
    const count = this.readCount();
    this.checkEntityPoints(count, start);
    const points: W2dPoint[] = [];
    if (opcode === 0x8d) {
      for (let index = 0; index < count; index += 1) points.push(this.readRelativePointI16());
    } else {
      for (let index = 0; index < count; index += 1) points.push(this.readRelativePointI32());
    }
    if (points.length === 0) return;
    this.emit({ kind: 'polymarker', points }, start, this.position - start, printableOpcode(opcode));
  }

  emit(geometry: W2dGeometry, offset: number, length: number, opcode: string): void {
    if (this.entities.length >= this.options.maxW2dEntities) {
      this.truncateOnEntityLimit(offset, opcode);
      return;
    }
    const points = geometryPointCount(geometry);
    this.checkEntityPoints(points, offset);
    this.accountPoints(points);
    const rendition = this.sharedRendition();
    const interned = this.internOpcode(opcode);
    const source = this.sourceSpan(offset, length, interned);
    this.entities.push(geometry, rendition, source);
  }

  /**
   * The current rendition as a shared snapshot. Consecutive drawables usually share one state, so the previous snapshot is reused until an attribute record
   * changes it.
   */
  sharedRendition(): W2dRendition {
    if (this.sharedRenditionSnapshot !== null && renditionEquals(this.sharedRenditionSnapshot, this.rendition)) return this.sharedRenditionSnapshot;
    // A state the stream had before (a drawing that goes back and forth between a few pens) is the snapshot it already holds.
    const key = renditionKey(this.rendition);
    const bucket = this.renditionPool.get(key);
    const known = bucket?.find((candidate) => renditionEquals(candidate, this.rendition));
    if (known !== undefined) {
      this.sharedRenditionSnapshot = known;
      return known;
    }
    const shared = structuredClone(this.rendition);
    if (bucket === undefined) this.renditionPool.set(key, [shared]);
    else bucket.push(shared);
    this.sharedRenditionSnapshot = shared;
    return shared;
  }

  internOpcode(opcode: string): string {
    const interned = this.opcodeNames.get(opcode);
    if (interned !== undefined) return interned;
    this.opcodeNames.set(opcode, opcode);
    return opcode;
  }

  /**
   * Soft `maxW2dEntities` limit: keep the drawables decoded so far, report once, and let the record loop stop at the next record boundary. Unlike the hard
   * limits this never fails the stream; the diagnostic carries the same bookkeeping as `W2D_STREAM_TRUNCATED` plus the limit itself.
   */
  truncateOnEntityLimit(start: number, opcode: string): void {
    if (this.entityLimitReached) return;
    this.entityLimitReached = true;
    this.complete = false;
    const limit = this.options.maxW2dEntities;
    const total = Math.max(this.data.length, 1);
    const consumedPercent = (start * 100) / total;
    const message = `W2D stream stopped at byte offset ${start} of ${total} decoded bytes (${fixed1(consumedPercent)}%): kept the first ${this.entities.length} drawable entities (max_w2d_entities = ${limit}) and skipped the rest of this W2D resource`;
    const location = this.sourceLocation(start);
    const sourceOffset = location === null ? null : location.offset;
    this.pushDiagnostic(
      'W2D_ENTITY_LIMIT_TRUNCATED',
      'warning',
      message,
      'kept the entities decoded before the limit and skipped the rest of this W2D resource',
      start,
      opcode
    );
    const details = this.diagnostics[this.diagnostics.length - 1].details;
    details.set('consumed_bytes', String(start));
    details.set('decoded_bytes', String(total));
    details.set('consumed_percent', fixed1(consumedPercent));
    details.set('entities_kept', String(this.entities.length));
    details.set('limit', String(limit));
    if (sourceOffset !== null) details.set('source_offset', String(sourceOffset));
  }

  sourceSpan(offset: number, length: number, opcode: string): W2dSourceSpan {
    const location = this.sourceLocation(offset);
    if (location === null) return { offset, length, opcode, decodedOffset: null, decodedLength: null, compressionDepth: 0 };
    if (location.compressionDepth === 0) {
      return { offset: location.offset, length, opcode, decodedOffset: null, decodedLength: null, compressionDepth: 0 };
    }
    return {
      offset: location.offset,
      length: location.length,
      opcode,
      decodedOffset: location.decodedOffset,
      decodedLength: length,
      compressionDepth: location.compressionDepth,
    };
  }

  accountPoints(count: number): void {
    this.totalPoints += count;
    if (this.totalPoints > this.options.maxW2dTotalPoints) {
      throw dwfErrors.w2dTotalPointLimitExceeded(this.resource, this.options.maxW2dTotalPoints);
    }
  }

  checkEntityPoints(count: number, offset: number): void {
    if (count > this.options.maxW2dPointsPerEntity) {
      throw dwfErrors.w2dPointLimitExceeded(this.resource, offset, count, this.options.maxW2dPointsPerEntity);
    }
  }

  private readBytes(count: number): number {
    const start = this.position;
    const end = start + count;
    if (end > this.data.length) throw this.errorAt(start, `truncated ${count}-byte operand`);
    this.position = end;
    return start;
  }

  readExact4(): Color {
    const at = this.readBytes(4);
    return [this.data[at], this.data[at + 1], this.data[at + 2], this.data[at + 3]];
  }

  readU8(): number {
    return this.data[this.readBytes(1)];
  }

  readI16(): number {
    const at = this.readBytes(2);
    return ((this.data[at] | (this.data[at + 1] << 8)) << 16) >> 16;
  }

  readU16(): number {
    const at = this.readBytes(2);
    return this.data[at] | (this.data[at + 1] << 8);
  }

  readI32(): number {
    const at = this.readBytes(4);
    const d = this.data;
    return (d[at] | (d[at + 1] << 8) | (d[at + 2] << 16) | (d[at + 3] << 24)) | 0;
  }

  readU32(): number {
    const at = this.readBytes(4);
    const d = this.data;
    return (d[at] | (d[at + 1] << 8) | (d[at + 2] << 16) | (d[at + 3] << 24)) >>> 0;
  }

  readCount(): number {
    const first = this.readU8();
    return first === 0 ? this.readU16() + 256 : first;
  }

  readRelativePointI16(): W2dPoint {
    const dx = this.readI16();
    const dy = this.readI16();
    return this.applyDelta(dx, dy);
  }

  readRelativePointI32(): W2dPoint {
    const dx = this.readI32();
    const dy = this.readI32();
    return this.applyDelta(dx, dy);
  }

  applyDelta(dx: number, dy: number): W2dPoint {
    const offset = Math.max(0, this.position - 1);
    const x = this.currentPoint.x + dx;
    if (!Number.isSafeInteger(x)) throw this.errorAt(offset, 'relative x coordinate overflow');
    const y = this.currentPoint.y + dy;
    if (!Number.isSafeInteger(y)) throw this.errorAt(offset, 'relative y coordinate overflow');
    this.currentPoint.x = x;
    this.currentPoint.y = y;
    return { x, y };
  }

  readRelativePointsI16(count: number, offset: number): W2dPoint[] {
    this.checkEntityPoints(count, offset);
    this.ensureRemaining(count * 4);
    const points = new Array<W2dPoint>(count);
    for (let index = 0; index < count; index += 1) points[index] = this.readRelativePointI16();
    return points;
  }

  readRelativePointsI32(count: number, offset: number): W2dPoint[] {
    this.checkEntityPoints(count, offset);
    this.ensureRemaining(count * 8);
    const points = new Array<W2dPoint>(count);
    for (let index = 0; index < count; index += 1) points[index] = this.readRelativePointI32();
    return points;
  }

  ensureRemaining(count: number): void {
    if (this.position + count > this.data.length) throw this.errorAt(this.position, `truncated ${count}-byte operand`);
  }

  readAsciiI64(): number {
    this.skipAsciiSeparators();
    const start = this.position;
    if (this.peek() === 0x2b || this.peek() === 0x2d) this.position += 1;
    const digitsStart = this.position;
    while (this.peek() !== undefined && (this.peek() as number) >= 0x30 && (this.peek() as number) <= 0x39) this.position += 1;
    if (this.position === digitsStart) throw this.errorAt(start, 'expected an ASCII integer operand');
    const text = Buffer.from(this.data.subarray(start, this.position)).toString('latin1');
    const value = parseSigned(text, 64);
    if (value === null) throw this.errorAt(start, 'invalid ASCII integer: number too large to fit in target type');
    return value;
  }

  readAsciiUsize(offset: number): number {
    const value = this.readAsciiI64();
    if (value < 0) throw this.errorAt(offset, 'point count must be non-negative');
    this.checkEntityPoints(value, offset);
    return value;
  }

  readAsciiPoint(): W2dPoint {
    const x = this.readAsciiI64();
    const y = this.readAsciiI64();
    return { x, y };
  }

  skipAsciiSeparators(): void {
    while (this.peek() !== undefined && (isW2dWhitespace(this.peek() as number) || this.peek() === 0x2c)) this.position += 1;
  }

  readW2dString(sourceOffset: number): string {
    this.skipWhitespace();
    const start = this.position;
    const first = this.peek();
    if (first === 0x27) {
      this.position += 1;
      const contentStart = this.position;
      let output: number[] | null = null;
      let escaped = false;
      for (let byte = this.peek(); byte !== undefined; byte = this.peek()) {
        this.position += 1;
        if (escaped) {
          output!.push(byte);
          escaped = false;
        } else if (byte === 0x5c) {
          if (output === null) {
            output = Array.from(this.data.subarray(contentStart, this.position - 1));
          }
          escaped = true;
        } else if (byte === 0x27) {
          return UTF8_LOSSY_DECODER.decode(
            output === null ? this.data.subarray(contentStart, this.position - 1) : Uint8Array.from(output)
          );
        } else if (output !== null) {
          output.push(byte);
        }
        this.checkStringSize(output === null ? this.position - contentStart : output.length, start);
      }
      throw this.errorAt(start, 'unterminated quoted W2D string');
    }
    if (first === 0x22) {
      this.position += 1;
      const digitsStart = this.position;
      while (this.peek() !== undefined && this.peek() !== 0x22) {
        const byte = this.peek() as number;
        if (!((byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66))) {
          throw this.errorAt(this.position, 'Unicode string contains non-hex data');
        }
        this.position += 1;
        this.checkStringSize(Math.floor((this.position - digitsStart) / 4), start);
      }
      if (this.peek() !== 0x22) throw this.errorAt(start, 'unterminated Unicode hex string');
      const digits = this.data.subarray(digitsStart, this.position);
      this.position += 1;
      if (digits.length % 4 !== 0) throw this.errorAt(start, 'Unicode hex string length is not divisible by four');
      const unitCount = digits.length >>> 2;
      const units = new Uint16Array(unitCount);
      for (let index = 0; index < unitCount; index += 1) {
        const o = index << 2;
        units[index] =
          (hexNibble(digits[o])! << 12) |
          (hexNibble(digits[o + 1])! << 8) |
          (hexNibble(digits[o + 2])! << 4) |
          hexNibble(digits[o + 3])!;
      }
      return utf16Lossy(units);
    }
    if (first === 0x7b) {
      this.position += 1;
      const characterCount = this.readI32();
      if (characterCount < 0) throw this.errorAt(start, 'binary Unicode string length cannot be negative');
      const byteCount = characterCount * 2;
      this.checkStringSize(byteCount, start);
      this.ensureRemaining(byteCount + 1);
      const units = new Uint16Array(characterCount);
      for (let index = 0; index < characterCount; index += 1) units[index] = this.readU16();
      if (this.readU8() !== 0x7d) throw this.errorAt(start, 'binary Unicode string has no closing brace');
      return utf16Lossy(units);
    }
    if (first !== undefined) {
      while (this.peek() !== undefined && !isW2dWhitespace(this.peek() as number) && this.peek() !== 0x28 && this.peek() !== 0x29) {
        this.position += 1;
        this.checkStringSize(this.position - start, start);
      }
      if (this.position === start) throw this.errorAt(sourceOffset, 'expected a W2D string operand');
      return UTF8_LOSSY_DECODER.decode(this.data.subarray(start, this.position));
    }
    throw this.errorAt(sourceOffset, 'missing W2D string operand');
  }

  checkStringSize(size: number, offset: number): void {
    if (size > this.options.maxW2dStringSize) throw dwfErrors.w2dStringLimitExceeded(this.resource, offset, this.options.maxW2dStringSize);
  }

  readU32At(offset: number): number {
    if (offset + 4 > this.data.length) throw this.errorAt(offset, 'truncated 32-bit operand');
    const d = this.data;
    return (d[offset] | (d[offset + 1] << 8) | (d[offset + 2] << 16) | (d[offset + 3] << 24)) >>> 0;
  }
}

const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false });
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

/** `String::from_utf16_lossy`. */
function utf16Lossy(units: Uint16Array): string {
  let text = '';
  const chunk = 8192;
  for (let start = 0; start < units.length; start += chunk) text += String.fromCharCode(...units.subarray(start, Math.min(start + chunk, units.length)));
  return text.toWellFormed();
}

/** The attributes that tell most renditions apart; `renditionEquals` decides between those with the same key. */
function renditionKey(rendition: W2dRendition): string {
  return `${rendition.color?.join(',') ?? ''}|${rendition.colorIndex}|${rendition.layer?.number ?? ''}|${rendition.line.weight}|${rendition.line.pattern}|${rendition.fill}|${rendition.font.height}`;
}

function renditionEquals(a: W2dRendition, b: W2dRendition): boolean {
  if (a.fill !== b.fill || a.visibility !== b.visibility || a.colorIndex !== b.colorIndex || a.fillPattern !== b.fillPattern || a.viewport !== b.viewport) {
    return false;
  }
  if ((a.color === null) !== (b.color === null)) return false;
  if (a.color !== null && b.color !== null && !a.color.every((channel, index) => channel === b.color?.[index])) return false;
  if ((a.layer === null) !== (b.layer === null)) return false;
  if (a.layer !== null && b.layer !== null && (a.layer.number !== b.layer.number || a.layer.name !== b.layer.name)) return false;
  for (const key of Object.keys(a.line) as Array<keyof W2dRendition['line']>) if (a.line[key] !== b.line[key]) return false;
  for (const key of Object.keys(a.font) as Array<keyof W2dRendition['font']>) if (a.font[key] !== b.font[key]) return false;
  return true;
}

function rootValues(node: Node, expectedName: string, resource: string, offset: number): Node[] {
  const values = nodeList(node);
  if (values === undefined) throw dwfErrors.invalidW2d(resource, offset, 'extended ASCII record is not a list');
  if (nodeText(values[0]) !== expectedName) throw dwfErrors.invalidW2d(resource, offset, `expected (${expectedName} ...) record`);
  return values;
}

function extendedName(raw: Uint8Array): string | null {
  if (raw.length < 1) return null;
  let start = -1;
  for (let index = 1; index < raw.length; index += 1) {
    if (!isAsciiWhitespace(raw[index])) {
      start = index;
      break;
    }
  }
  if (start < 0) return null;
  let end = raw.length;
  for (let index = start; index < raw.length; index += 1) {
    if (isAsciiWhitespace(raw[index]) || raw[index] === 0x29) {
      end = index;
      break;
    }
  }
  try {
    return UTF8_FATAL_DECODER.decode(raw.subarray(start, end));
  } catch {
    return null;
  }
}

const isAsciiWhitespace = (byte: number): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;

function requiredText(node: Node | undefined, resource: string, offset: number, label: string): string {
  const text = nodeText(node);
  if (text === undefined) throw dwfErrors.invalidW2d(resource, offset, `${label} is missing or is not a scalar`);
  return text;
}

function requiredI64(node: Node | undefined, resource: string, offset: number, label: string): number {
  const value = requiredText(node, resource, offset, label);
  const parsed = parseSigned(value, 64);
  if (parsed === null) {
    const reason = /^[+-]?\d+$/.test(value) ? 'number too large to fit in target type' : value === '' ? 'cannot parse integer from empty string' : 'invalid digit found in string';
    throw dwfErrors.invalidW2d(resource, offset, `invalid ${label} ${JSON.stringify(value)}: ${reason}`);
  }
  return parsed;
}

function requiredI32(node: Node | undefined, resource: string, offset: number, label: string): number {
  const value = requiredI64(node, resource, offset, label);
  if (value < -(2 ** 31) || value >= 2 ** 31) throw dwfErrors.invalidW2d(resource, offset, `${label} is outside the 32-bit range`);
  return value;
}

function requiredU8(node: Node | undefined, resource: string, offset: number, label: string): number {
  const value = requiredI64(node, resource, offset, label);
  if (value < 0 || value > 255) throw dwfErrors.invalidW2d(resource, offset, `${label} is outside the byte range`);
  return value;
}

function requiredU16(node: Node | undefined, resource: string, offset: number, label: string): number {
  const value = requiredI64(node, resource, offset, label);
  if (value < 0 || value > U16_MAX) throw dwfErrors.invalidW2d(resource, offset, `${label} is outside the 16-bit unsigned range`);
  return value;
}

function colorChannel(value: number, resource: string, offset: number): number {
  if (value < 0 || value > 255) throw dwfErrors.invalidW2d(resource, offset, `color channel ${value} is outside the byte range`);
  return value;
}

function requiredUsize(node: Node | undefined, resource: string, offset: number, label: string): number {
  const value = requiredI64(node, resource, offset, label);
  if (value < 0) throw dwfErrors.invalidW2d(resource, offset, `${label} must be non-negative`);
  return value;
}

function collectI64(nodes: Node[], resource: string, offset: number): number[] {
  const output: number[] = [];
  const visit = (node: Node): void => {
    if (node.kind === 'atom') {
      const parsed = parseSigned(node.value, 64);
      if (parsed === null) {
        const reason = /^[+-]?\d+$/.test(node.value) ? 'number too large to fit in target type' : 'invalid digit found in string';
        throw dwfErrors.invalidW2d(resource, offset, `invalid integer operand ${JSON.stringify(node.value)}: ${reason}`);
      }
      output.push(parsed);
    } else if (node.kind === 'string') {
      throw dwfErrors.invalidW2d(resource, offset, `expected an integer, got string ${JSON.stringify(node.value)}`);
    } else {
      for (const value of node.values) visit(value);
    }
  };
  for (const node of nodes) visit(node);
  return output;
}

function parsePointsFromNodes(nodes: Node[], resource: string, offset: number): W2dPoint[] {
  const numbers = collectI64(nodes, resource, offset);
  if (numbers.length % 2 !== 0) throw dwfErrors.invalidW2d(resource, offset, `point list contains ${numbers.length} coordinate values`);
  const points: W2dPoint[] = [];
  for (let index = 0; index < numbers.length; index += 2) points.push({ x: numbers[index], y: numbers[index + 1] });
  return points;
}

function parseAsciiColorMapNodes(values: Node[], resource: string, offset: number): Color[] {
  const count = requiredUsize(values[1], resource, offset, 'ColorMap count');
  if (count < 1 || count > 256) throw dwfErrors.invalidW2d(resource, offset, 'ColorMap count must be between 1 and 256');
  const channels = collectI64(values.slice(2), resource, offset);
  if (channels.length !== count * 4) {
    throw dwfErrors.invalidW2d(resource, offset, `ColorMap declares ${count} colors but contains ${channels.length} channels`);
  }
  const colors: Color[] = [];
  for (let index = 0; index < channels.length; index += 4) {
    colors.push([
      colorChannel(channels[index], resource, offset),
      colorChannel(channels[index + 1], resource, offset),
      colorChannel(channels[index + 2], resource, offset),
      colorChannel(channels[index + 3], resource, offset),
    ]);
  }
  return colors;
}

function parseHexBytes(nodes: Node[], resource: string, offset: number): Uint8Array {
  let digits = '';
  const collect = (node: Node): boolean => {
    if (node.kind === 'list') return node.values.every(collect);
    digits += node.value;
    return true;
  };
  if (!nodes.every(collect) || Buffer.byteLength(digits) % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) {
    throw dwfErrors.invalidW2d(resource, offset, 'hex data contains invalid digits or an odd digit count');
  }
  const output = new Uint8Array(digits.length / 2);
  for (let index = 0; index < output.length; index += 1) output[index] = Number.parseInt(digits.slice(2 * index, 2 * index + 2), 16);
  return output;
}

function hexNibble(byte: number): number | null {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  return null;
}

function normalizeImageFormat(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[ -]/g, '_');
  switch (normalized) {
    case 'bitonal':
    case 'bitonal_mapped':
      return 'bitonal_mapped';
    case 'group3x':
    case 'group_3x':
    case 'group3x_mapped':
    case 'group_3x_mapped':
      return 'group3x_mapped';
    case 'group4x':
    case 'group_4x':
    case 'group4x_mapped':
    case 'group_4x_mapped':
      return 'group4x_mapped';
    default:
      return normalized;
  }
}

function imageFormatForOpcode(opcode: number): string {
  switch (opcode) {
    case 0x0002:
      return 'bitonal_mapped';
    case 0x0003:
      return 'group3x_mapped';
    case 0x0004:
      return 'indexed';
    case 0x0005:
      return 'mapped';
    case 0x0006:
      return 'rgb';
    case 0x0007:
      return 'rgba';
    case 0x0008:
      return 'jpeg';
    case 0x0009:
      return 'group4';
    case 0x000c:
      return 'png';
    case 0x000d:
      return 'group4x_mapped';
    default:
      return 'unknown';
  }
}

function parseUnits(node: Node, resource: string, offset: number): W2dUnits {
  const values = rootValues(node, 'Units', resource, offset);
  const name = nodeText(values[1]) ?? '';
  const numbers: number[] = [];
  for (const value of values.slice(2)) nodeNumbers(value, numbers);
  if (numbers.length !== 16) throw dwfErrors.invalidW2d(resource, offset, `Units transform requires 16 numbers, got ${numbers.length}`);
  return { name, transform: numbers };
}

function parseContours(node: Node, resource: string, offset: number, options: ParseOptions): W2dPoint[][] {
  const values = rootValues(node, 'Contour', resource, offset);
  const contourCount = requiredUsize(values[1], resource, offset, 'contour count');
  if (contourCount > options.maxW2dPointsPerEntity) throw dwfErrors.w2dPointLimitExceeded(resource, offset, contourCount, options.maxW2dPointsPerEntity);
  if (values.length < 2 + contourCount) throw dwfErrors.invalidW2d(resource, offset, 'Contour record is missing per-contour point counts');
  const counts = values.slice(2, 2 + contourCount).map((value) => requiredUsize(value, resource, offset, 'contour point count'));
  let total = 0;
  for (const count of counts) {
    total += count;
    if (!Number.isSafeInteger(total)) throw dwfErrors.invalidW2d(resource, offset, 'Contour point count overflow');
  }
  if (total > options.maxW2dPointsPerEntity) throw dwfErrors.w2dPointLimitExceeded(resource, offset, total, options.maxW2dPointsPerEntity);
  const points = parsePointsFromNodes(values.slice(2 + contourCount), resource, offset);
  if (points.length !== total) throw dwfErrors.invalidW2d(resource, offset, `Contour declares ${total} points but contains ${points.length}`);
  let at = 0;
  return counts.map((count) => {
    const contour = points.slice(at, at + count);
    at += count;
    return contour;
  });
}

function angle(value: number, resource: string, offset: number): number {
  if (value < 0 || value > 0xffffffff) throw dwfErrors.invalidW2d(resource, offset, `angle ${value} must be non-negative`);
  return value;
}

function decimalRevision(version: string): number | null {
  const dot = version.indexOf('.');
  if (dot < 0) return null;
  const major = parseUnsigned(version.slice(0, dot), 16);
  const minor = parseUnsigned(version.slice(dot + 1), 16);
  if (major === null || minor === null) return null;
  const value = major * 100 + minor;
  return value > U16_MAX ? null : value;
}

function parseBool(value: string): boolean | null {
  switch (value.toLowerCase()) {
    case 'true':
    case 'on':
    case 'yes':
    case '1':
      return true;
    case 'false':
    case 'off':
    case 'no':
    case '0':
      return false;
    default:
      return null;
  }
}

function geometryPointCount(geometry: W2dGeometry): number {
  switch (geometry.kind) {
    case 'line':
      return 2;
    case 'polyline':
    case 'polymarker':
    case 'polygon':
    case 'poly_bezier':
    case 'polytriangle':
    case 'textured_polytriangle':
    case 'gouraud_polyline':
    case 'gouraud_polytriangle':
      return geometry.points.length;
    case 'contour_set':
      return geometry.contours.reduce((sum, contour) => sum + contour.length, 0);
    case 'image':
      return 2;
    case 'circle':
    case 'ellipse':
      return 1;
    case 'text':
      return 1 + (geometry.bounds === null ? 0 : 4);
  }
}

const LINE_PATTERN_NAMES = [
  '',
  'Solid',
  'Dashed',
  'Dotted',
  'Dash_Dot',
  'Short_Dash',
  'Medium_Dash',
  'Long_Dash',
  'Short_Dash_X2',
  'Medium_Dash_X2',
  'Long_Dash_X2',
  'Medium_Long_Dash',
  'Medium_Dash_Short_Dash_Short_Dash',
  'Long_Dash_Short_Dash',
  'Long_Dash_Dot_Dot',
  'Long_Dash_Dot',
  'Medium_Dash_Dot_Short_Dash_Dot',
  'Sparse_Dot',
  'ISO_Dash',
  'ISO_Dash_Space',
  'ISO_Long_Dash_Dot',
  'ISO_Long_Dash_Double_Dot',
  'ISO_Long_Dash_Triple_Dot',
  'ISO_Dot',
  'ISO_Long_Dash_Short_Dash',
  'ISO_Long_Dash_Double_Short_Dash',
  'ISO_Dash_Dot',
  'ISO_Double_Dash_Dot',
  'ISO_Dash_Double_Dot',
  'ISO_Double_Dash_Double_Dot',
  'ISO_Dash_Triple_Dot',
  'ISO_Double_Dash_Triple_Dot',
  'Decorated_Tracks',
  'Decorated_Wide_Tracks',
  'Decorated_Circle_Fence',
  'Decorated_Square_Fence',
];

function linePatternName(index: number): string {
  const name = LINE_PATTERN_NAMES[index];
  return name === undefined || name === '' ? `index:${index}` : name;
}

function printableOpcode(opcode: number): string {
  if (opcode >= 0x21 && opcode <= 0x7e) return String.fromCharCode(opcode);
  return `0x${opcode.toString(16).toUpperCase().padStart(2, '0')}`;
}

function isW2dWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

const INFORMATIONAL_EXTENDED_OPCODES: ReadonlySet<string> = new Set([
  'Alignment',
  'Author',
  'Background',
  'BlockMeaning',
  'CodePage',
  'ColorMap',
  'Comment',
  'Comments',
  'Copyright',
  'Created',
  'Creator',
  'Description',
  'DrawingInfo',
  'Embed',
  'EmbedFile',
  'GroupBegin',
  'GroupEnd',
  'Guid',
  'GuidList',
  'InkedArea',
  'Keywords',
  'LinesOverwrite',
  'Modified',
  'NamedView',
  'Node',
  'NonStdFontList',
  'Orientation',
  'PenPattern',
  'PenPatOptions',
  'PlotInfo',
  'PlotOptimized',
  'Projection',
  'SourceCreated',
  'SourceFilename',
  'SourceModified',
  'Time',
  'Title',
  'URL',
  'UserData',
  'View',
]);

function isInformationalExtendedOpcode(name: string): boolean {
  return INFORMATIONAL_EXTENDED_OPCODES.has(name);
}
