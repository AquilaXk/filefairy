import { CorruptStreamError } from '../types';

export interface SequentialMapGroup {
  startCharCode: number;
  endCharCode: number;
  startGlyphID: number;
}

/**
 * Creates an OpenType cmap Format 4 subtable (Windows Unicode BMP, 16-bit)
 */
export function createFormat4Subtable(bmpMappings: Array<{ charCode: number; glyphId: number }>): Buffer {
  const sorted = bmpMappings
    .filter((m) => m.charCode <= 0xffff && m.charCode >= 0)
    .sort((a, b) => a.charCode - b.charCode);

  const deduped: Array<{ charCode: number; glyphId: number }> = [];
  for (const m of sorted) {
    if (deduped.length === 0 || deduped[deduped.length - 1].charCode !== m.charCode) {
      deduped.push(m);
    }
  }

  interface Fmt4Seg {
    startCode: number;
    endCode: number;
    idDelta: number;
  }
  const segments: Fmt4Seg[] = [];

  for (let i = 0; i < deduped.length; i++) {
    const curr = deduped[i];
    const delta = (curr.glyphId - curr.charCode) & 0xffff;
    const lastSeg = segments[segments.length - 1];

    if (
      lastSeg &&
      curr.charCode === lastSeg.endCode + 1 &&
      delta === lastSeg.idDelta
    ) {
      lastSeg.endCode = curr.charCode;
    } else {
      segments.push({
        startCode: curr.charCode,
        endCode: curr.charCode,
        idDelta: delta,
      });
    }
  }

  // Always append sentinel segment 0xFFFF
  segments.push({
    startCode: 0xffff,
    endCode: 0xffff,
    idDelta: 1,
  });

  const segCount = segments.length;
  const segCountX2 = segCount << 1;
  const entrySelector = 31 - Math.clz32(segCount);
  const searchRange = 2 << entrySelector;
  const rangeShift = segCountX2 - searchRange;

  const length = 16 + 8 * segCount;
  const buf = Buffer.alloc(length);

  buf.writeUInt16BE(4, 0); // format
  buf.writeUInt16BE(length, 2);
  buf.writeUInt16BE(0, 4); // language
  buf.writeUInt16BE(segCountX2, 6);
  buf.writeUInt16BE(searchRange, 8);
  buf.writeUInt16BE(entrySelector, 10);
  buf.writeUInt16BE(rangeShift, 12);

  let offset = 14;
  for (let i = 0; i < segCount; i++) {
    buf.writeUInt16BE(segments[i].endCode, offset);
    offset += 2;
  }

  buf.writeUInt16BE(0, offset); // reservedPad
  offset += 2;

  for (let i = 0; i < segCount; i++) {
    buf.writeUInt16BE(segments[i].startCode, offset);
    offset += 2;
  }

  for (let i = 0; i < segCount; i++) {
    buf.writeUInt16BE(segments[i].idDelta & 0xffff, offset);
    offset += 2;
  }

  for (let i = 0; i < segCount; i++) {
    buf.writeUInt16BE(0, offset); // idRangeOffset = 0 (direct delta mapping)
    offset += 2;
  }

  return buf;
}

/**
 * Creates an OpenType cmap Format 12 subtable (Segmented Coverage, 32-bit UCS-4)
 * Fully compliant with ISO/IEC 14496-22 supporting Astral Unicode planes (CJK Ext B-I, Emojis).
 */
export function createFormat12Subtable(mappings: Array<{ charCode: number; glyphId: number }>): Buffer {
  const sorted = mappings
    .filter((m) => m.charCode >= 0)
    .sort((a, b) => a.charCode - b.charCode);

  const deduped: Array<{ charCode: number; glyphId: number }> = [];
  for (const m of sorted) {
    if (deduped.length === 0 || deduped[deduped.length - 1].charCode !== m.charCode) {
      deduped.push(m);
    }
  }

  const groups: SequentialMapGroup[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const curr = deduped[i];
    const lastGroup = groups[groups.length - 1];

    if (
      lastGroup &&
      curr.charCode === lastGroup.endCharCode + 1 &&
      curr.glyphId === lastGroup.startGlyphID + (curr.charCode - lastGroup.startCharCode)
    ) {
      lastGroup.endCharCode = curr.charCode;
    } else {
      groups.push({
        startCharCode: curr.charCode,
        endCharCode: curr.charCode,
        startGlyphID: curr.glyphId,
      });
    }
  }

  const length = 16 + 12 * groups.length;
  const buf = Buffer.alloc(length);

  buf.writeUInt16BE(12, 0); // format = 12
  buf.writeUInt16BE(0, 2); // reserved = 0
  buf.writeUInt32BE(length, 4); // length
  buf.writeUInt32BE(0, 8); // language = 0
  buf.writeUInt32BE(groups.length, 12); // nGroups

  let offset = 16;
  for (const g of groups) {
    buf.writeUInt32BE(g.startCharCode, offset);
    buf.writeUInt32BE(g.endCharCode, offset + 4);
    buf.writeUInt32BE(g.startGlyphID, offset + 8);
    offset += 12;
  }

  return buf;
}

/**
 * Generates standard dual cmap table containing:
 * - Subtable 0: Platform 3 Encoding 1 (Format 4, 16-bit BMP)
 * - Subtable 1: Platform 3 Encoding 10 (Format 12, 32-bit UCS-4 Astral)
 */
export function createDualCmapTable(mappings: Array<{ charCode: number; glyphId: number }>): Buffer {
  const fmt4 = createFormat4Subtable(mappings);
  const fmt12 = createFormat12Subtable(mappings);

  const padFmt4 = (4 - (fmt4.length % 4)) % 4;
  const numSubtables = 2;
  const headerLen = 4 + numSubtables * 8; // 20 bytes

  const offsetFmt4 = headerLen;
  const offsetFmt12 = offsetFmt4 + fmt4.length + padFmt4;
  const totalLength = offsetFmt12 + fmt12.length;
  const finalPad = (4 - (totalLength % 4)) % 4;
  const buf = Buffer.alloc(totalLength + finalPad);
  buf.writeUInt16BE(0, 0);
  buf.writeUInt16BE(numSubtables, 2);
  buf.writeUInt16BE(3, 4);
  buf.writeUInt16BE(1, 6);
  buf.writeUInt32BE(offsetFmt4, 8);
  buf.writeUInt16BE(3, 12);
  buf.writeUInt16BE(10, 14);
  buf.writeUInt32BE(offsetFmt12, 16);
  fmt4.copy(buf, offsetFmt4);
  fmt12.copy(buf, offsetFmt12);
  return buf;
}

export const MAX_CMAP_FORMAT12_CODEPOINTS = 262_144;
const MAX_UNICODE_CODEPOINT = 0x10ffff;

function parseFormat12Cmap(data: Buffer, fmt12Offset: number, map: Map<number, number>): void {
  if (fmt12Offset + 16 > data.length) throw new CorruptStreamError('Truncated cmap format 12 header.');
  const subtableLength = data.readUInt32BE(fmt12Offset + 4);
  const nGroups = data.readUInt32BE(fmt12Offset + 12);
  if (nGroups > MAX_CMAP_FORMAT12_CODEPOINTS || subtableLength < 16 + nGroups * 12 || fmt12Offset + subtableLength > data.length) {
    throw new CorruptStreamError(`Invalid cmap format 12 group count (${nGroups}).`);
  }
  let grpOffset = fmt12Offset + 16;
  let mappedCodepoints = 0;
  let prevEndCharCode = -1;
  for (let i = 0; i < nGroups; i++, grpOffset += 12) {
    const startCharCode = data.readUInt32BE(grpOffset);
    const endCharCode = data.readUInt32BE(grpOffset + 4);
    const startGlyphID = data.readUInt32BE(grpOffset + 8);
    const rangeSpan = endCharCode - startCharCode + 1;
    mappedCodepoints += rangeSpan;
    if (startCharCode <= prevEndCharCode || startCharCode > endCharCode || endCharCode > MAX_UNICODE_CODEPOINT || startGlyphID + rangeSpan - 1 > 0xffff || mappedCodepoints > MAX_CMAP_FORMAT12_CODEPOINTS) {
      throw new CorruptStreamError(`Invalid cmap format 12 group (${startCharCode}..${endCharCode}, glyph ${startGlyphID}).`);
    }
    prevEndCharCode = endCharCode;
    for (let c = startCharCode; c <= endCharCode; c++) map.set(c, startGlyphID + (c - startCharCode));
  }
}

export function parseCmapTable(data: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  if (!data || data.length < 4) return map;
  const numSubtables = data.readUInt16BE(2);
  let fmt12Offset = -1;
  let fmt4Offset = -1;
  for (let i = 0; i < numSubtables; i++) {
    const recOffset = 4 + i * 8;
    if (recOffset + 8 > data.length) break;
    const subtableOffset = data.readUInt32BE(recOffset + 4);
    if (subtableOffset + 2 <= data.length) {
      const format = data.readUInt16BE(subtableOffset);
      if (format === 12) fmt12Offset = subtableOffset;
      else if (format === 4 && fmt4Offset === -1) fmt4Offset = subtableOffset;
    }
  }
  if (fmt12Offset >= 0) parseFormat12Cmap(data, fmt12Offset, map);
  if (fmt4Offset >= 0 && fmt4Offset + 16 <= data.length) {
    const segCount = Math.floor(data.readUInt16BE(fmt4Offset + 6) / 2);
    if (fmt4Offset + 16 + 8 * segCount <= data.length) {
      const endCodeOffset = fmt4Offset + 14;
      const startCodeOffset = fmt4Offset + 16 + 2 * segCount;
      const idDeltaOffset = fmt4Offset + 16 + 4 * segCount;
      const idRangeOffset = fmt4Offset + 16 + 6 * segCount;
      for (let s = 0; s < segCount; s++) {
        const endCode = data.readUInt16BE(endCodeOffset + s * 2);
        const startCode = data.readUInt16BE(startCodeOffset + s * 2);
        const idDelta = data.readInt16BE(idDeltaOffset + s * 2);
        const rangeOffset = data.readUInt16BE(idRangeOffset + s * 2);
        if (startCode === 0xffff && endCode === 0xffff) continue;
        for (let c = startCode; c <= endCode; c++) {
          if (map.has(c)) continue;
          let gid = 0;
          if (rangeOffset === 0) {
            gid = (c + idDelta) & 0xffff;
          } else {
            const roAddress = idRangeOffset + s * 2 + rangeOffset + (c - startCode) * 2;
            if (roAddress + 2 <= data.length) {
              const rawGid = data.readUInt16BE(roAddress);
              gid = rawGid === 0 ? 0 : (rawGid + idDelta) & 0xffff;
            }
          }
          if (gid !== 0) map.set(c, gid);
        }
      }
    }
  }
  return map;
}

/** Outline data that createCanonicalFont turns into glyf, loca and matching metrics tables. */
