import { ConversionFailedError } from '../types';
import { escapeMarkupAttribute } from '../text/escape';
import { parseCmapTable } from './font-cmap';
import { isXmlCharacter, parseSvgFontDocument, type SvgFont } from './font-svg';
import { parseSvgPathData, SvgPathDataError, type SvgSubpath } from './font-svg-path';
import {
  DEFAULT_ASCENT_PER_EM,
  FEWEST_DISTINCT_POINTS_PER_CONTOUR,
  FontOutlinesMissingError,
  HHEA_ASCENDER_OFFSET,
  HHEA_DESCENDER_OFFSET,
  HHEA_VERTICAL_METRICS_END,
  MAX_UNITS_PER_EM,
  MIN_UNITS_PER_EM,
  QUADRATIC_TOLERANCE_PER_EM,
  SVG_FONT_MAX_TOTAL_POINTS,
  TRUETYPE_MAX_POINTS_PER_GLYPH,
  cubicToQuadraticBezier,
  dropRepeatedPoints,
  readAdvanceWidth,
  readCffGlyphRecords,
  readUnitsPerEm,
  roundedGlyphPoint,
  type BezierPoint,
} from './font-outlines';
import { createCanonicalFont, type ParsedFont, type SfntTable } from './font';

export interface GlyphPoint {
  x: number;
  y: number;
  onCurve: boolean;
}

/**
 * Parses TrueType simple glyph outlines from 'glyf' table data (Apple & Microsoft OpenType spec)
 */
export function parseSimpleGlyph(data: Buffer, offset: number): GlyphPoint[][] {
  if (offset + 10 > data.length) return [];
  const numberOfContours = data.readInt16BE(offset);
  if (numberOfContours <= 0) return []; // Blank or composite glyph

  let p = offset + 10;
  if (p + numberOfContours * 2 > data.length) return [];

  const endPtsOfContours: number[] = [];
  for (let c = 0; c < numberOfContours; c++) {
    endPtsOfContours.push(data.readUInt16BE(p));
    p += 2;
  }

  const numPoints = endPtsOfContours[numberOfContours - 1] + 1;
  if (p + 2 > data.length) return [];
  const instructionLength = data.readUInt16BE(p);
  p += 2 + instructionLength; // Skip instructions

  if (p > data.length) return [];

  // 1. Unpack Flags
  const flags = new Uint8Array(numPoints);
  let ptIdx = 0;
  while (ptIdx < numPoints && p < data.length) {
    const flag = data[p++];
    flags[ptIdx++] = flag;
    if (flag & 0x08) { // REPEAT_FLAG
      const repeatCount = data[p++] || 0;
      for (let r = 0; r < repeatCount && ptIdx < numPoints; r++) {
        flags[ptIdx++] = flag;
      }
    }
  }

  // 2. Unpack X Coordinates (Deltas -> Absolute)
  const xs = new Int32Array(numPoints);
  let currentX = 0;
  for (let i = 0; i < numPoints && p <= data.length; i++) {
    const f = flags[i];
    if (f & 0x02) { // X_SHORT_VECTOR
      const d = data[p++];
      currentX += (f & 0x10) ? d : -d;
    } else {
      if (!(f & 0x10)) { // 2 bytes delta
        if (p + 2 <= data.length) {
          currentX += data.readInt16BE(p);
          p += 2;
        }
      } // else dx = 0
    }
    xs[i] = currentX;
  }

  // 3. Unpack Y Coordinates (Deltas -> Absolute)
  const ys = new Int32Array(numPoints);
  let currentY = 0;
  for (let i = 0; i < numPoints && p <= data.length; i++) {
    const f = flags[i];
    if (f & 0x04) { // Y_SHORT_VECTOR
      const d = data[p++];
      currentY += (f & 0x20) ? d : -d;
    } else {
      if (!(f & 0x20)) { // 2 bytes delta
        if (p + 2 <= data.length) {
          currentY += data.readInt16BE(p);
          p += 2;
        }
      } // else dy = 0
    }
    ys[i] = currentY;
  }

  // 4. Split into Contours
  const contours: GlyphPoint[][] = [];
  let startIndex = 0;
  for (let c = 0; c < numberOfContours; c++) {
    const endIndex = endPtsOfContours[c];
    const contour: GlyphPoint[] = [];
    for (let i = startIndex; i <= endIndex && i < numPoints; i++) {
      contour.push({
        x: xs[i],
        y: ys[i],
        onCurve: (flags[i] & 0x01) !== 0,
      });
    }
    if (contour.length > 0) {
      contours.push(contour);
    }
    startIndex = endIndex + 1;
  }

  return contours;
}

/**
 * Converts TrueType contours with implicit midpoints between consecutive off-curve points
 * into exact SVG quadratic Bezier path commands (M, L, Q, Z)
 */
export function contoursToSvgPath(contours: GlyphPoint[][], flipY = false): string {
  const parts: string[] = [];

  for (const contour of contours) {
    if (contour.length === 0) continue;
    const n = contour.length;

    // Step 1: Expand implicit midpoints between consecutive off-curve points
    const expanded: GlyphPoint[] = [];
    for (let i = 0; i < n; i++) {
      const curr = contour[i];
      const next = contour[(i + 1) % n];
      expanded.push(curr);
      if (!curr.onCurve && !next.onCurve) {
        expanded.push({
          x: Math.round((curr.x + next.x) / 2),
          y: Math.round((curr.y + next.y) / 2),
          onCurve: true,
        });
      }
    }

    // Step 2: Rotate contour so it starts on an on-curve point
    const firstOn = expanded.findIndex((pt) => pt.onCurve);
    if (firstOn === -1) continue;
    const pts = [...expanded.slice(firstOn), ...expanded.slice(0, firstOn)];
    const m = pts.length;

    const yCoord = (y: number) => (flipY ? -y : y);

    let d = `M${pts[0].x} ${yCoord(pts[0].y)}`;
    let i = 1;
    while (i < m) {
      const pt = pts[i];
      if (pt.onCurve) {
        d += ` L${pt.x} ${yCoord(pt.y)}`;
        i++;
      } else {
        const ctrl = pt;
        const end = pts[(i + 1) % m];
        d += ` Q${ctrl.x} ${yCoord(ctrl.y)} ${end.x} ${yCoord(end.y)}`;
        i += 2;
      }
    }
    d += ' Z';
    parts.push(d);
  }

  return parts.join(' ');
}

/** Maps each glyph ID to the first Unicode character the cmap assigns to it. */
export function buildGlyphToUnicodeMap(cmapTable: SfntTable | undefined): Map<number, string> {
  const glyphToUnicode = new Map<number, string>();
  if (cmapTable && cmapTable.data && cmapTable.data.length >= 4) {
    const codePointMap = parseCmapTable(cmapTable.data);
    for (const [codePoint, gId] of codePointMap.entries()) {
      if (!glyphToUnicode.has(gId)) {
        try {
          glyphToUnicode.set(gId, String.fromCodePoint(codePoint));
        } catch {
          glyphToUnicode.set(gId, String.fromCodePoint(codePoint & 0xffff));
        }
      }
    }
  }
  return glyphToUnicode;
}

export interface SvgGlyphRecord {
  glyphId: number;
  /** The character the cmap maps to this glyph; '' when none (or when XML cannot carry it). */
  unicode: string;
  /** Glyph name declared by the source (SVG glyph-name), '' when none. */
  name: string;
  d: string;
  advWidth: number;
}

export function writableUnicode(glyphToUnicode: Map<number, string>, glyphId: number): string {
  const char = glyphToUnicode.get(glyphId);
  return char !== undefined && isXmlCharacter(char.codePointAt(0) as number) ? char : '';
}

/** Reads every glyph of a TrueType font (including .notdef) as an SVG path with its advance. */
function readTrueTypeGlyphRecords(font: ParsedFont): SvgGlyphRecord[] {
  const glyfTable = font.tables['glyf'];
  const locaTable = font.tables['loca'];
  const headTable = font.tables['head'];
  const hmtxTable = font.tables['hmtx'];
  const hheaTable = font.tables['hhea'];

  if (!glyfTable || !locaTable || !headTable) {
    return [];
  }

  const isShortLoca = headTable.data.length >= 52 && headTable.data.readInt16BE(50) === 0;
  const numGlyphs = isShortLoca ? Math.floor(locaTable.data.length / 2) - 1 : Math.floor(locaTable.data.length / 4) - 1;
  if (numGlyphs <= 0) return [];

  const numOfHMetrics = hheaTable && hheaTable.data.length >= 36 ? hheaTable.data.readUInt16BE(34) : 1;
  const glyphToUnicode = buildGlyphToUnicodeMap(font.tables['cmap']);
  const unitsPerEm = readUnitsPerEm(font);

  const records: SvgGlyphRecord[] = [];
  for (let g = 0; g < numGlyphs; g++) {
    const offset = isShortLoca ? locaTable.data.readUInt16BE(g * 2) * 2 : locaTable.data.readUInt32BE(g * 4);
    const nextOffset = isShortLoca ? locaTable.data.readUInt16BE((g + 1) * 2) * 2 : locaTable.data.readUInt32BE((g + 1) * 4);
    const advWidth = readAdvanceWidth(hmtxTable?.data, numOfHMetrics, g, unitsPerEm);

    let d = '';
    if (nextOffset > offset && offset < glyfTable.data.length) {
      d = contoursToSvgPath(parseSimpleGlyph(glyfTable.data, offset));
    }
    records.push({ glyphId: g, unicode: writableUnicode(glyphToUnicode, g), name: font.glyphNames?.[g] ?? '', d, advWidth });
  }
  return records;
}

/**
 * Extracts authentic vector glyphs from TrueType 'glyf', 'loca', and 'cmap' tables. The .notdef
 * glyph is left out (an SVG font stores it as missing-glyph), and so is every glyph that is neither
 * mapped to a character nor named, since an SVG font addresses glyphs by character or name only.
 */
export function extractTrueTypeGlyphs(font: ParsedFont): Array<{ unicode: string; d: string; advWidth: number; name?: string }> {
  return readTrueTypeGlyphRecords(font)
    .filter((record) => record.glyphId > 0 && (record.unicode !== '' || record.name !== ''))
    .map(({ unicode, d, advWidth, name }) => (name === '' ? { unicode, d, advWidth } : { unicode, d, advWidth, name }));
}

/** Em size, ascent and descent for the SVG font-face, from head and hhea (descent is negative). */
function readSvgFontMetrics(font: ParsedFont): { unitsPerEm: number; ascent: number; descent: number } {
  const unitsPerEm = readUnitsPerEm(font);
  const hhea = font.tables['hhea'];
  if (!hhea || hhea.data.length < HHEA_VERTICAL_METRICS_END) {
    const ascent = Math.round(unitsPerEm * DEFAULT_ASCENT_PER_EM);
    return { unitsPerEm, ascent, descent: ascent - unitsPerEm };
  }
  return {
    unitsPerEm,
    ascent: hhea.data.readInt16BE(HHEA_ASCENDER_OFFSET),
    descent: hhea.data.readInt16BE(HHEA_DESCENDER_OFFSET),
  };
}

function glyphElement(record: SvgGlyphRecord): string {
  const attributes: string[] = [];
  if (record.unicode !== '') attributes.push(`unicode="${escapeMarkupAttribute(record.unicode)}"`);
  if (record.name !== '') attributes.push(`glyph-name="${escapeMarkupAttribute(record.name)}"`);
  attributes.push(`horiz-adv-x="${record.advWidth}"`);
  if (record.d !== '') attributes.push(`d="${record.d}"`);
  return `<glyph ${attributes.join(' ')} />`;
}

/**
 * Encodes ParsedFont into W3C SVG Font representation. The metrics, advances, missing-glyph and
 * glyph paths all come from the font; a font without outlines is rejected.
 */
export function encodeSvgFont(font: ParsedFont, defaultName: string): Buffer {
  try {
    return encodeSvgFontDocument(font, defaultName);
  } catch (error) {
    // The runtime refuses strings past its length limit with a RangeError; report it as a conversion failure.
    if (error instanceof RangeError) {
      throw new ConversionFailedError('Cannot write an SVG font: the glyph outlines are too large for one document.');
    }
    throw error;
  }
}

function encodeSvgFontDocument(font: ParsedFont, defaultName: string): Buffer {
  const family = font.fontFamily || defaultName || 'FileFairyFont';

  // Real outlines only: TrueType glyf, or the CFF charstrings of an OpenType CFF font.
  let records = readTrueTypeGlyphRecords(font);
  const hasOutlines = (list: SvgGlyphRecord[]): boolean => list.some((record) => record.glyphId > 0 && record.d !== '');
  if (!hasOutlines(records) && font.tables['CFF ']) {
    records = readCffGlyphRecords(font);
  }
  if (!hasOutlines(records)) {
    throw new FontOutlinesMissingError(
      'Cannot write an SVG font: the font has no extractable glyph outlines (no non-empty glyf glyphs or CFF glyphs).'
    );
  }
  // The .notdef glyph becomes missing-glyph with its own outline (none when the font draws nothing).
  const notdef = records[0];
  const addressable = records.filter((record) => record.glyphId > 0 && (record.unicode !== '' || record.name !== ''));

  const { unitsPerEm, ascent, descent } = readSvgFontMetrics(font);
  const missingAttributes = [`horiz-adv-x="${notdef.advWidth}"`];
  if (notdef.d !== '') missingAttributes.push(`d="${notdef.d}"`);
  const glyphsXml = addressable.map(glyphElement);

  const svg = `<?xml version="1.0" standalone="no"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg">
  <defs>
    <font id="${escapeMarkupAttribute(family)}" horiz-adv-x="${unitsPerEm}">
      <font-face font-family="${escapeMarkupAttribute(family)}" units-per-em="${unitsPerEm}" ascent="${ascent}" descent="${descent}" />
      <missing-glyph ${missingAttributes.join(' ')} />
      ${glyphsXml.join('\n      ')}
    </font>
  </defs>
</svg>`;

  return Buffer.from(svg, 'utf-8');
}


export interface CanonicalFontOutlines {
  unitsPerEm: number;
  ascent: number;
  /** Distance below the baseline as a positive number. */
  descent: number;
  /** One entry per glyph id; glyph 0 is .notdef. */
  glyphs: Array<{ contours: GlyphPoint[][]; advWidth: number }>;
  /** Authored glyph names, one per glyph id ('' when a glyph has none). */
  glyphNames?: string[];
}

/** Largest deviation of an SVG arc from the true ellipse, per em, so 0.1 font units at 1000 units per em. */
const SVG_ARC_TOLERANCE_PER_EM = 0.0001;
/** A quadratic piece adds its off-curve control point and its on-curve end point. */
const QUAD_SEGMENT_POINTS = 2;

/** Output points that the glyphs of one SVG font may still produce, shared by every glyph of the font. */
interface SvgPointBudget {
  pointsLeft: number;
}

/**
 * Turns SVG path data into TrueType contours: lines and exact quadratics are kept, cubics and arcs
 * become chains of quadratics within the quadratic tolerance, and every point lands on the integer grid.
 * Points are counted as they are produced, so a glyph that passes the glyf limit of 65,535 points, or
 * a font that passes the shared budget, stops converting at once instead of after every glyph is built.
 */
function svgPathToContours(
  d: string | null,
  label: string,
  tolerances: { quadratic: number; arc: number },
  budget: SvgPointBudget
): GlyphPoint[][] {
  if (d === null || d.trim() === '') return [];
  let subpaths: SvgSubpath[];
  try {
    subpaths = parseSvgPathData(d, { arcTolerance: tolerances.arc });
  } catch (error) {
    if (error instanceof SvgPathDataError) throw new SvgPathDataError(`SVG font ${label}: ${error.message}`);
    throw error;
  }
  const subject = `Cannot convert the SVG font to TrueType: ${label}`;
  const contours: GlyphPoint[][] = [];
  let glyphPoints = 0;
  const spend = (count: number): void => {
    glyphPoints += count;
    budget.pointsLeft -= count;
    if (glyphPoints > TRUETYPE_MAX_POINTS_PER_GLYPH) {
      throw new ConversionFailedError(`${subject} needs more than ${TRUETYPE_MAX_POINTS_PER_GLYPH} points.`);
    }
    if (budget.pointsLeft < 0) {
      throw new ConversionFailedError(
        `Cannot convert the SVG font to TrueType: its glyphs need more than ${SVG_FONT_MAX_TOTAL_POINTS} points together (reached at ${label}).`
      );
    }
  };
  for (const subpath of subpaths) {
    const points: GlyphPoint[] = [roundedGlyphPoint(subpath.start, true, subject)];
    spend(1);
    let current: BezierPoint = subpath.start;
    for (const segment of subpath.segments) {
      if (segment.kind === 'line') {
        points.push(roundedGlyphPoint(segment.to, true, subject));
        spend(1);
      } else if (segment.kind === 'quad') {
        points.push(roundedGlyphPoint(segment.c, false, subject), roundedGlyphPoint(segment.to, true, subject));
        spend(QUAD_SEGMENT_POINTS);
      } else {
        for (const piece of cubicToQuadraticBezier(current, segment.c1, segment.c2, segment.to, tolerances.quadratic)) {
          points.push(roundedGlyphPoint(piece.q, false, subject), roundedGlyphPoint(piece.p, true, subject));
          spend(QUAD_SEGMENT_POINTS);
        }
      }
      current = segment.to;
    }
    const kept = dropRepeatedPoints(points);
    if (kept.length >= FEWEST_DISTINCT_POINTS_PER_CONTOUR) contours.push(kept);
  }
  return contours;
}

/**
 * Decodes an SVG font into ParsedFont with real glyf outlines: every glyph's path data (M L H V C
 * S Q T A Z, absolute and relative) becomes a TrueType contour, units-per-em, ascent and descent
 * set the metrics, horiz-adv-x the advances, unicode the cmap and glyph-name the glyph names.
 * A font without any usable glyph path throws FontOutlinesMissingError.
 */
export function decodeSvgFont(buffer: Buffer, defaultName: string): ParsedFont {
  const svg: SvgFont | null = parseSvgFontDocument(buffer.toString('utf-8'));
  if (svg === null) {
    throw new FontOutlinesMissingError('Cannot read the SVG font: the document has no <font> element with glyphs.');
  }
  const unitsPerEm = Math.round(svg.unitsPerEm);
  if (!(unitsPerEm >= MIN_UNITS_PER_EM && unitsPerEm <= MAX_UNITS_PER_EM)) {
    throw new ConversionFailedError(
      `Invalid SVG font: units-per-em ${svg.unitsPerEm} is outside ${MIN_UNITS_PER_EM}-${MAX_UNITS_PER_EM}.`
    );
  }
  const tolerances = {
    quadratic: unitsPerEm * QUADRATIC_TOLERANCE_PER_EM,
    arc: unitsPerEm * SVG_ARC_TOLERANCE_PER_EM,
  };

  const budget: SvgPointBudget = { pointsLeft: SVG_FONT_MAX_TOTAL_POINTS };
  const glyphs: CanonicalFontOutlines['glyphs'] = [];
  const glyphNames: string[] = [''];
  const mappings: Array<{ charCode: number; glyphId: number }> = [];
  const mapped = new Set<number>();
  const notdef = svg.missingGlyph;
  glyphs.push({
    contours: notdef === null ? [] : svgPathToContours(notdef.d, 'missing-glyph', tolerances, budget),
    advWidth: notdef === null ? svg.advance : notdef.advance,
  });
  svg.glyphs.forEach((glyph) => {
    const glyphId = glyphs.length;
    glyphs.push({
      contours: svgPathToContours(glyph.d, glyph.label, tolerances, budget),
      advWidth: glyph.advance,
    });
    glyphNames.push(glyph.glyphName ?? '');
    // The first glyph for a character wins; a multi-character unicode (ligature) has no cmap entry,
    // and neither has a glyph that only serves one language or one contextual Arabic form.
    if (glyph.codePoint !== null && glyph.isDefaultForm && !mapped.has(glyph.codePoint)) {
      mapped.add(glyph.codePoint);
      mappings.push({ charCode: glyph.codePoint, glyphId });
    }
  });

  if (!glyphs.some((glyph) => glyph.contours.length > 0)) {
    throw new FontOutlinesMissingError('Cannot convert the SVG font: none of its glyphs has a usable path (d attribute).');
  }
  return createCanonicalFont(buffer, svg.family ?? defaultName, mappings, {
    unitsPerEm,
    ascent: svg.ascent,
    descent: svg.descent,
    glyphs,
    glyphNames,
  });
}

