/*
 * Port of crates/ezdwf-core/src/dwfx/font.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The Rust `ttf-parser` face is a small reader over the repository's SFNT decoder (`decodeSfnt`) and strict glyf reader (`readGlyfOutlines`): `head`,
 * `maxp`, `hhea`, `hmtx`, `cmap` (formats 4 and 12) and TrueType outlines. A font with CFF outlines yields no outline and the caller falls back to the
 * Unicode string, which is what the Rust code does for a font its parser rejects.
 */
import { decodeSfnt } from '../../font';
import { readGlyfOutlines } from '../../font-glyf';
import {
  XPS_IDENTITY,
  type XpsGlyphs,
  type XpsPathFigure,
  type XpsPathGeometry,
  type XpsPathSegment,
  type XpsPoint,
} from './dwfx-model';

const OBFUSCATED_FONT_CONTENT_TYPE = 'application/vnd.ms-package.obfuscated-opentype';

/** A failure with the text the Rust code returns as `Err(String)`. */
export class GlyphOutlineError extends Error {}

export function prepareFontData(packagedData: Uint8Array, fontPart: string, contentType: string | null): Buffer {
  const fontData = Buffer.from(packagedData);
  if (isObfuscatedFont(contentType)) deobfuscateFont(fontData, fontPart);
  return fontData;
}

export function isObfuscatedFont(contentType: string | null): boolean {
  return contentType !== null && contentType.toLowerCase() === OBFUSCATED_FONT_CONTENT_TYPE;
}

export function validateGlyphSpec(glyphs: XpsGlyphs): string | null {
  if (glyphs.sideways && glyphs.bidiLevel !== null && glyphs.bidiLevel % 2 === 1) {
    return 'Glyphs cannot combine odd BidiLevel with IsSideways=true';
  }
  if (glyphs.styleSimulations !== null) {
    const normalized = glyphs.styleSimulations.toLowerCase();
    if (!['none', 'boldsimulation', 'italicsimulation', 'bolditalicsimulation'].includes(normalized)) {
      return `invalid Glyphs.StyleSimulations value ${JSON.stringify(glyphs.styleSimulations)}`;
    }
  }
  if (glyphs.indices !== null) {
    try {
      parseIndices(glyphs.indices);
    } catch (error) {
      if (error instanceof GlyphOutlineError) return error.message;
      throw error;
    }
  }
  return null;
}

function fontFaceIndex(uri: string): number {
  const hash = uri.lastIndexOf('#');
  if (hash < 0) return 0;
  const fragment = uri.slice(hash + 1);
  if (fragment === '' || !/^\d+$/.test(fragment)) throw new GlyphOutlineError(`invalid TrueType collection face fragment ${JSON.stringify(fragment)}`);
  const index = Number(fragment);
  if (index > 0xffffffff) throw new GlyphOutlineError(`TrueType collection face index is too large: ${JSON.stringify(fragment)}`);
  return index;
}

function deobfuscateFont(data: Buffer, part: string): void {
  if (data.length < 32) throw new GlyphOutlineError('obfuscated font is shorter than 32 bytes');
  const filename = part.slice(part.lastIndexOf('/') + 1);
  const stem = filename.split('.')[0];
  const groups = stem.split('-');
  if (groups.length !== 5 || groups[0].length !== 8 || groups[1].length !== 4 || groups[2].length !== 4 || groups[3].length !== 4 || groups[4].length !== 12) {
    throw new GlyphOutlineError(`obfuscated font part name has no GUID: ${JSON.stringify(filename)}`);
  }
  const hex = groups.join('');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new GlyphOutlineError(`invalid GUID in obfuscated font part ${JSON.stringify(filename)}`);
  const raw = Array.from({ length: 16 }, (_, index) => Number.parseInt(hex.slice(2 * index, 2 * index + 2), 16));
  const guid = [raw[3], raw[2], raw[1], raw[0], raw[5], raw[4], raw[7], raw[6], raw[8], raw[9], raw[10], raw[11], raw[12], raw[13], raw[14], raw[15]];
  const key = [guid[15], guid[14], guid[13], guid[12], guid[11], guid[10], guid[9], guid[8], guid[6], guid[7], guid[4], guid[5], guid[0], guid[1], guid[2], guid[3]];
  for (let index = 0; index < 32; index += 1) data[index] ^= key[index % key.length];
}

interface IndexMapping {
  clusterUnits: number;
  clusterGlyphs: number;
  glyphIndex: number | null;
  advancePercent: number | null;
  uOffsetPercent: number;
  vOffsetPercent: number;
}

interface GlyphPlacement {
  glyphId: number;
  advance: number;
  uOffset: number;
  vOffset: number;
}

/** A TrueType face: the tables the outline builder reads. */
class Face {
  readonly unitsPerEm: number;
  readonly numberOfGlyphs: number;
  readonly ascender: number;
  readonly descender: number;
  private readonly hmtx: Buffer | null;
  private readonly numberOfHMetrics: number;
  private readonly cmapLookup: (codePoint: number) => number;
  private outlines: ReturnType<typeof readGlyfOutlines> | null = null;

  constructor(private readonly font: Buffer) {
    let parsed: ReturnType<typeof decodeSfnt>;
    try {
      parsed = decodeSfnt(font, 'font');
    } catch (error) {
      throw new GlyphOutlineError(`packaged OpenType font could not be parsed: ${(error as Error).message}`);
    }
    if (parsed.flavor !== 'TrueType') throw new GlyphOutlineError('packaged OpenType font could not be parsed: CFF outlines are not read');
    const head = parsed.tables['head']?.data;
    const maxp = parsed.tables['maxp']?.data;
    const hhea = parsed.tables['hhea']?.data;
    if (!head || head.length < 54 || !maxp || maxp.length < 6 || !hhea || hhea.length < 36) {
      throw new GlyphOutlineError('packaged OpenType font could not be parsed: MalformedFont');
    }
    this.unitsPerEm = head.readUInt16BE(18);
    if (this.unitsPerEm === 0) throw new GlyphOutlineError('packaged OpenType font could not be parsed: MalformedFont');
    this.numberOfGlyphs = maxp.readUInt16BE(4);
    this.ascender = hhea.readInt16BE(4);
    this.descender = hhea.readInt16BE(6);
    this.numberOfHMetrics = hhea.readUInt16BE(34);
    this.hmtx = parsed.tables['hmtx']?.data ?? null;
    this.cmapLookup = buildCmapLookup(parsed.tables['cmap']?.data ?? null);
    this.parsedTables = parsed.tables;
    this.indexToLocFormat = head.readInt16BE(50);
  }

  private readonly parsedTables: Record<string, { data: Buffer }>;
  private readonly indexToLocFormat: number;

  glyphIndex(codePoint: number): number | null {
    const glyph = this.cmapLookup(codePoint);
    return glyph === 0 ? null : glyph;
  }

  glyphHorAdvance(glyphId: number): number | null {
    if (this.hmtx === null || this.numberOfHMetrics === 0) return null;
    const index = Math.min(glyphId, this.numberOfHMetrics - 1);
    const at = index * 4;
    return at + 2 <= this.hmtx.length ? this.hmtx.readUInt16BE(at) : null;
  }

  outline(glyphId: number): Array<Array<{ x: number; y: number; onCurve: boolean }>> {
    if (this.outlines === null) {
      const glyf = this.parsedTables['glyf']?.data;
      const loca = this.parsedTables['loca']?.data;
      if (!glyf || !loca) throw new GlyphOutlineError('packaged OpenType font has no glyf outlines');
      try {
        this.outlines = readGlyfOutlines({ glyf, loca, indexToLocFormat: this.indexToLocFormat, numGlyphs: this.numberOfGlyphs });
      } catch (error) {
        throw new GlyphOutlineError(`packaged OpenType font could not be parsed: ${(error as Error).message}`);
      }
    }
    return this.outlines[glyphId] ?? [];
  }
}

function buildCmapLookup(cmap: Buffer | null): (codePoint: number) => number {
  if (cmap === null || cmap.length < 4) return () => 0;
  const count = cmap.readUInt16BE(2);
  let best: { offset: number; rank: number } | null = null;
  for (let index = 0; index < count && 4 + 8 * index + 8 <= cmap.length; index += 1) {
    const platform = cmap.readUInt16BE(4 + 8 * index);
    const encoding = cmap.readUInt16BE(6 + 8 * index);
    const offset = cmap.readUInt32BE(8 + 8 * index);
    const rank = platform === 3 && encoding === 10 ? 4 : platform === 0 && encoding >= 4 ? 4 : platform === 3 && encoding === 1 ? 3 : platform === 0 ? 2 : 0;
    if (rank > 0 && (best === null || rank > best.rank)) best = { offset, rank };
  }
  if (best === null || best.offset + 4 > cmap.length) return () => 0;
  const base = best.offset;
  const format = cmap.readUInt16BE(base);
  if (format === 4) {
    const segCount = cmap.readUInt16BE(base + 6) / 2;
    const endAt = base + 14;
    const startAt = endAt + 2 * segCount + 2;
    const deltaAt = startAt + 2 * segCount;
    const rangeAt = deltaAt + 2 * segCount;
    if (rangeAt + 2 * segCount > cmap.length) return () => 0;
    return (codePoint) => {
      if (codePoint > 0xffff) return 0;
      for (let segment = 0; segment < segCount; segment += 1) {
        const end = cmap.readUInt16BE(endAt + 2 * segment);
        if (codePoint > end) continue;
        const start = cmap.readUInt16BE(startAt + 2 * segment);
        if (codePoint < start) return 0;
        const delta = cmap.readInt16BE(deltaAt + 2 * segment);
        const rangeOffset = cmap.readUInt16BE(rangeAt + 2 * segment);
        if (rangeOffset === 0) return (codePoint + delta) & 0xffff;
        const glyphAt = rangeAt + 2 * segment + rangeOffset + 2 * (codePoint - start);
        if (glyphAt + 2 > cmap.length) return 0;
        const glyph = cmap.readUInt16BE(glyphAt);
        return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
      }
      return 0;
    };
  }
  if (format === 12) {
    const groups = cmap.readUInt32BE(base + 12);
    return (codePoint) => {
      for (let group = 0; group < groups && base + 16 + 12 * group + 12 <= cmap.length; group += 1) {
        const at = base + 16 + 12 * group;
        const start = cmap.readUInt32BE(at);
        const end = cmap.readUInt32BE(at + 4);
        if (codePoint >= start && codePoint <= end) return cmap.readUInt32BE(at + 8) + (codePoint - start);
      }
      return 0;
    };
  }
  return () => 0;
}

export function buildGlyphOutline(glyphs: XpsGlyphs, fontData: Buffer): XpsPathGeometry {
  const faceIndex = fontFaceIndex(glyphs.fontUri);
  if (faceIndex !== 0) throw new GlyphOutlineError('packaged OpenType font could not be parsed: TrueType collections are not read');
  const face = new Face(fontData);
  const placements = glyphPlacements(glyphs, face);
  const scale = glyphs.fontRenderingEmSize / face.unitsPerEm;
  const rtl = glyphs.bidiLevel !== null && glyphs.bidiLevel % 2 === 1;
  const simulations = glyphs.styleSimulations?.toLowerCase() ?? '';
  const italic = simulations.includes('italic');
  const bold = simulations.includes('bold');
  let penX = glyphs.origin.x;
  const penY = glyphs.origin.y;
  const figures: XpsPathFigure[] = [];
  for (const placement of placements) {
    const direction = rtl ? -1 : 1;
    const baseX = rtl ? penX - placement.advance : penX;
    const simulationOffset = bold ? glyphs.fontRenderingEmSize * 0.01 : 0;
    const origin: XpsPoint = { x: baseX + direction * placement.uOffset + simulationOffset, y: penY - placement.vOffset - simulationOffset };
    const collector = new GlyphOutlineCollector(
      origin,
      scale,
      glyphs.sideways,
      italic,
      face.ascender * scale,
      (face.glyphHorAdvance(placement.glyphId) ?? 0) * scale
    );
    collector.outline(face.outline(placement.glyphId));
    figures.push(...collector.finish());
    penX += direction * placement.advance;
  }
  return { fillRule: 'nonzero', figures, data: null, transform: XPS_IDENTITY };
}

function glyphPlacements(glyphs: XpsGlyphs, face: Face): GlyphPlacement[] {
  const mappings = glyphs.indices !== null && glyphs.indices !== '' ? parseIndices(glyphs.indices) : null;
  const utf16: number[] = [];
  for (let index = 0; index < glyphs.unicodeString.length; index += 1) utf16.push(glyphs.unicodeString.charCodeAt(index));
  const em = glyphs.fontRenderingEmSize;
  const bold = (glyphs.styleSimulations?.toLowerCase() ?? '').includes('bold');
  const output: GlyphPlacement[] = [];
  let unitCursor = 0;
  let pendingCluster: { remaining: number; units: number[]; position: number } | null = null;
  if (mappings !== null) {
    for (const mapping of mappings) {
      let cluster: number[];
      let glyphPosition: number;
      if (pendingCluster !== null) {
        const pending: { remaining: number; units: number[]; position: number } = pendingCluster;
        pendingCluster = null;
        if (mapping.clusterUnits !== 1 || mapping.clusterGlyphs !== 1) throw new GlyphOutlineError('nested Glyphs cluster mapping is invalid');
        cluster = pending.units;
        if (pending.remaining > 1) pendingCluster = { remaining: pending.remaining - 1, units: pending.units, position: pending.position + 1 };
        glyphPosition = pending.position;
      } else {
        const end = unitCursor + mapping.clusterUnits;
        if (utf16.length > 0 && end > utf16.length) throw new GlyphOutlineError('Glyphs.Indices consumes more UTF-16 units than UnicodeString');
        const units = utf16.slice(unitCursor, end);
        unitCursor = Math.min(end, utf16.length);
        if (mapping.clusterGlyphs > 1) pendingCluster = { remaining: mapping.clusterGlyphs - 1, units: [...units], position: 1 };
        cluster = units;
        glyphPosition = 0;
      }
      let glyphId: number;
      if (mapping.glyphIndex !== null) {
        if (mapping.glyphIndex >= face.numberOfGlyphs) throw new GlyphOutlineError(`Glyphs.Indices references missing glyph ${mapping.glyphIndex}`);
        glyphId = mapping.glyphIndex;
      } else {
        glyphId = implicitGlyph(face, cluster, glyphPosition);
      }
      output.push(placement(glyphs, face, glyphId, mapping, em, bold));
    }
    if (pendingCluster !== null) throw new GlyphOutlineError('Glyphs.Indices cluster ended before all glyphs were specified');
  }
  const rest = String.fromCharCode(...utf16.slice(unitCursor)).toWellFormed();
  for (const character of rest) {
    const glyphId = face.glyphIndex(character.codePointAt(0) as number) ?? 0;
    output.push(defaultPlacement(glyphs, face, glyphId, em, bold));
  }
  return output;
}

function implicitGlyph(face: Face, units: number[], position: number): number {
  const text = String.fromCharCode(...units);
  if (!text.isWellFormed()) throw new GlyphOutlineError('Glyphs cluster contains an unpaired UTF-16 surrogate');
  const characters = Array.from(text);
  const character = characters.length === 1 ? characters[0] : characters[position];
  if (character === undefined) throw new GlyphOutlineError('Glyphs cluster without explicit glyph indices is not one-to-one');
  return face.glyphIndex(character.codePointAt(0) as number) ?? 0;
}

function placement(glyphs: XpsGlyphs, face: Face, glyphId: number, mapping: IndexMapping, em: number, bold: boolean): GlyphPlacement {
  const advance = mapping.advancePercent === null ? defaultAdvance(glyphs, face, glyphId, em, bold) : (mapping.advancePercent * em) / 100;
  return { glyphId, advance, uOffset: (mapping.uOffsetPercent * em) / 100, vOffset: (mapping.vOffsetPercent * em) / 100 };
}

function defaultPlacement(glyphs: XpsGlyphs, face: Face, glyphId: number, em: number, bold: boolean): GlyphPlacement {
  return { glyphId, advance: defaultAdvance(glyphs, face, glyphId, em, bold), uOffset: 0, vOffset: 0 };
}

function defaultAdvance(glyphs: XpsGlyphs, face: Face, glyphId: number, em: number, bold: boolean): number {
  const units = glyphs.sideways ? face.ascender - face.descender : (face.glyphHorAdvance(glyphId) ?? 0);
  let advance = (units * em) / face.unitsPerEm;
  if (bold) advance += em * 0.02;
  return advance;
}

function parseIndices(value: string): IndexMapping[] {
  return value.split(';').map(parseIndexMapping);
}

function parseIndexMapping(raw: string): IndexMapping {
  const value = raw.trim();
  let clusterUnits = 1;
  let clusterGlyphs = 1;
  let tail = value;
  if (value.startsWith('(')) {
    const body = value.slice(1);
    const close = body.indexOf(')');
    if (close < 0) throw new GlyphOutlineError("Glyphs.Indices cluster is missing ')'");
    const cluster = body.slice(0, close);
    const colon = cluster.indexOf(':');
    const units = colon < 0 ? cluster : cluster.slice(0, colon);
    const glyphs = colon < 0 ? '1' : cluster.slice(colon + 1);
    clusterUnits = positiveUsize(units, 'cluster code-unit count');
    clusterGlyphs = positiveUsize(glyphs, 'cluster glyph count');
    tail = body.slice(close + 1);
  }
  const fields = tail.split(',');
  const glyph = fields[0] ?? '';
  let glyphIndex: number | null = null;
  if (glyph !== '') {
    if (!/^\+?\d+$/.test(glyph) || Number(glyph) > 0xffff) throw new GlyphOutlineError(`invalid Glyphs glyph index ${JSON.stringify(glyph)}`);
    glyphIndex = Number(glyph);
  }
  const advancePercent = optionalNumber(fields[1], 'advance width');
  if (advancePercent !== null && advancePercent < 0) throw new GlyphOutlineError('Glyphs advance width must be non-negative');
  const uOffsetPercent = optionalNumber(fields[2], 'u offset') ?? 0;
  const vOffsetPercent = optionalNumber(fields[3], 'v offset') ?? 0;
  if (fields.length > 4) throw new GlyphOutlineError('Glyphs.Indices mapping has more than four fields');
  return { clusterUnits, clusterGlyphs, glyphIndex, advancePercent, uOffsetPercent, vOffsetPercent };
}

function positiveUsize(value: string, name: string): number {
  if (!/^\+?\d+$/.test(value)) throw new GlyphOutlineError(`invalid Glyphs ${name} ${JSON.stringify(value)}`);
  const parsed = Number(value);
  if (parsed === 0) throw new GlyphOutlineError(`Glyphs ${name} must be positive`);
  return parsed;
}

function optionalNumber(value: string | undefined, name: string): number | null {
  if (value === undefined || value === '') return null;
  if (!/^[+-]?(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)$/.test(value)) {
    throw new GlyphOutlineError(`invalid Glyphs ${name} ${JSON.stringify(value)}`);
  }
  return Number(value);
}

class GlyphOutlineCollector {
  private figures: XpsPathFigure[] = [];
  private current: XpsPathFigure | null = null;

  constructor(
    private readonly origin: XpsPoint,
    private readonly scale: number,
    private readonly sideways: boolean,
    private readonly italic: boolean,
    private readonly ascender: number,
    private readonly glyphWidth: number
  ) {}

  point(x: number, y: number): XpsPoint {
    let localX = x * this.scale;
    const localY = -y * this.scale;
    if (this.italic) {
      const skew = y * this.scale * Math.tan((20 * Math.PI) / 180);
      localX += this.sideways ? -skew : skew;
    }
    if (this.sideways) {
      const centeredX = localX - this.glyphWidth / 2;
      const topY = localY + this.ascender;
      return { x: this.origin.x + topY, y: this.origin.y - centeredX };
    }
    return { x: this.origin.x + localX, y: this.origin.y + localY };
  }

  finishCurrent(closed: boolean): void {
    if (this.current !== null) {
      this.current.closed = closed;
      this.figures.push(this.current);
      this.current = null;
    }
  }

  moveTo(x: number, y: number): void {
    this.finishCurrent(false);
    this.current = { start: this.point(x, y), segments: [], closed: false, filled: true };
  }

  lineTo(x: number, y: number): void {
    const end = this.point(x, y);
    this.current?.segments.push({ kind: 'line', end, stroked: false, smoothJoin: false } satisfies XpsPathSegment);
  }

  quadTo(x1: number, y1: number, x: number, y: number): void {
    const control = this.point(x1, y1);
    const end = this.point(x, y);
    this.current?.segments.push({ kind: 'quadratic_bezier', control, end, stroked: false, smoothJoin: true });
  }

  close(): void {
    this.finishCurrent(true);
  }

  /** Walks TrueType contours the way an outline builder is driven: implied on-curve points between consecutive off-curve points. */
  outline(contours: Array<Array<{ x: number; y: number; onCurve: boolean }>>): void {
    for (const contour of contours) {
      if (contour.length === 0) continue;
      let startIndex = contour.findIndex((point) => point.onCurve);
      let start: { x: number; y: number };
      if (startIndex < 0) {
        // all off-curve: start at the midpoint of the first two
        const first = contour[0];
        const last = contour[contour.length - 1];
        start = { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
        startIndex = contour.length - 1;
      } else {
        start = contour[startIndex];
      }
      this.moveTo(start.x, start.y);
      const count = contour.length;
      let pending: { x: number; y: number } | null = null;
      for (let step = 1; step <= count; step += 1) {
        const point = contour[(startIndex + step) % count];
        const isStartPoint = step === count && contour[startIndex].onCurve;
        if (isStartPoint) {
          if (pending !== null) this.quadTo(pending.x, pending.y, start.x, start.y);
          pending = null;
          break;
        }
        if (point.onCurve) {
          if (pending === null) this.lineTo(point.x, point.y);
          else this.quadTo(pending.x, pending.y, point.x, point.y);
          pending = null;
        } else {
          if (pending !== null) this.quadTo(pending.x, pending.y, (pending.x + point.x) / 2, (pending.y + point.y) / 2);
          pending = point;
        }
      }
      if (pending !== null) this.quadTo(pending.x, pending.y, start.x, start.y);
      this.close();
    }
  }

  finish(): XpsPathFigure[] {
    this.finishCurrent(false);
    return this.figures;
  }
}
