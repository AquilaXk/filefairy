import { createHash } from 'node:crypto';
import { ZipArchive } from '../archive/zip-archive';
import { escapeXml10 } from '../text/escape';
import { CadExpansionLimitError, CadGeometryError, UnprocessableCadInputError } from '../types';
import type { DxfDrawing, DxfStroke, DxfText, Point } from './cad-dxf';
import { imageToPng } from './cad-dwf-images';
import {
  clamp,
  entityInk,
  figureCommands,
  fitWhipText,
  geometryCommands,
  gouraudParts,
  HAIRLINE_PT,
  MARKER_HALF_SIZE_PT,
  measureHelveticaWidthPt,
  sheetPage,
  toPage,
  type ColoredPart,
  type PathCommand,
  type Rgb,
  type SheetPage,
} from './cad-dwf-paths';
import { reportConversionWarning } from './conversion-warnings';
import { obfuscateFont, withPngDensity96 } from './openxps';
import { loadFontCoverageIndex, toDrawableText, type PdfFontFace } from './pdf-fonts';
import { TextMeter } from './text-wrap';
import type { NormalizedClip, NormalizedEntity, NormalizedSheet } from './vendor/ezdwf/normalized';

/**
 * Clean-room DWFx (ECMA-388 OpenXPS / OPC package with DWFx document sequence and manifest) writer.
 *
 * Encodes 2D CAD drawings (`DxfDrawing`) and normalized DWF sheets (`NormalizedSheet`) as a compliant OPC ZIP package
 * carrying both the standard XPS FixedDocumentSequence (`FixedDocumentSequence.fdseq`) and the DWFx document sequence
 * (`DWFDocumentSequence.dwfseq` + `dwf/manifest.xml`) so standard XPS viewers and CAD DWFx readers both render the exact
 * vector geometry, styles, embedded obfuscated OpenType fonts, and raster pictures.
 */

export const DWFX_MIME_TYPE = 'model/vnd.dwfx+xps';

const XPS_NS = 'http://schemas.microsoft.com/xps/2005/06';
const OPC_CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OPC_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const FIXED_REP_REL = 'http://schemas.microsoft.com/xps/2005/06/fixedrepresentation';
const REQUIRED_RESOURCE_REL = 'http://schemas.microsoft.com/xps/2005/06/required-resource';
const CORE_PROPS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';
// DWFx package relationship types and XML namespace identifiers defined by the format specs. These are opaque identifiers,
// never fetched over the network; switching http:// to https:// changes the identifier and breaks DWFx readers.
const DWFX_DOC_SEQ_REL = 'http://schemas.autodesk.com/dwfx/2007/relationships/documentsequence'; // NOSONAR
const DWFX_DOC_REL = 'http://schemas.autodesk.com/dwfx/2007/relationships/document'; // NOSONAR
const DWFX_DOC_SEQ_NS = 'http://schemas.dwf.autodesk.com/dwfx/2006/11'; // NOSONAR
const DWFX_DOC_SEQ_CONTENT_TYPE = 'application/vnd.adsk-package.dwfx-dwfdocumentsequence+xml';
const EPLOT_INTERFACE_ID = '715941D4-1AC2-4545-8185-BC40E053B551';
const FONT_CONTENT_TYPE = 'application/vnd.ms-package.obfuscated-opentype';

const DIP_PER_POINT = 96 / 72;
/** Default long side of a DXF page in XPS DIPs (768 DIP = 8 inches = 576 pt, matching the PDF writer). */
const DXF_LONG_SIDE_DIP = 768;
const DXF_MARGIN_SHARE = 0.02;
const DXF_STROKE_DIP = 1;
const DXF_STROKE_COLOR = '#FF5C6BC0';
const DXF_TEXT_COLOR = '#FF1F2340';
const MTEXT_LINE_PITCH = 5 / 3;
const TEXT_WIDTH_PER_CHARACTER = 0.6;
const ANCHOR_SHARE: Readonly<Record<DxfText['anchor'], number>> = { start: 0, middle: 0.5, end: 1 };

const MIN_PAGE_DIP = 1;
/** Maximum page dimension in DIPs (19,200 DIP = 200 inches = 14,400 pt). */
const MAX_PAGE_DIP = 19_200;
const MIN_ARC_RADIUS_DIP = 1e-3;
const MAX_PATH_CHUNK_FIGURES = 512;
const FULL_TURN = 2 * Math.PI;
const NEAR_FULL_TURN = FULL_TURN - 1e-4;
const GUID_HEX_DIGITS = 32;

/** Fail-closed writer limits aligned with the reader's per-job caps. */
export const MAX_DWFX_SHEETS = 512;
export const MAX_DWFX_VISUALS = 1_000_000;
export const MAX_DWFX_PATH_SEGMENTS = 10_000_000;

interface DwfxBudget {
  visuals: number;
  segments: number;
}

interface DwfxBuiltPage {
  name: string;
  widthDip: number;
  heightDip: number;
  xml: string;
  requiredResources: string[];
}

function escapeXmlAttr(value: string): string {
  return escapeXml10(value);
}

function escapeXpsUnicodeString(value: string): string {
  const prefixed = value.startsWith('{') ? `{}${value}` : value;
  return escapeXml10(prefixed);
}

function assertFiniteDip(value: number): number {
  if (!Number.isFinite(value)) {
    throw new CadGeometryError('Cannot write DWFx geometry with non-finite coordinates.');
  }
  return value;
}

function fmtDip(value: number): string {
  assertFiniteDip(value);
  const rounded = Math.abs(value) < 1e-6 ? 0 : Math.round(value * 1000) / 1000;
  return String(rounded);
}

function fmtMatrix(value: number): string {
  if (!Number.isFinite(value)) {
    throw new CadGeometryError('Cannot write DWFx transform with non-finite entries.');
  }
  const rounded = Math.abs(value) < 1e-9 ? 0 : Math.round(value * 1_000_000) / 1_000_000;
  return String(rounded);
}

function argbHex(color: Rgb, alpha = 1): string {
  const a = Math.max(0, Math.min(255, Math.round(alpha * 255)));
  const r = Math.max(0, Math.min(255, Math.round(color[0])));
  const g = Math.max(0, Math.min(255, Math.round(color[1])));
  const b = Math.max(0, Math.min(255, Math.round(color[2])));
  return `#${a.toString(16).padStart(2, '0')}${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
}

function chargeVisual(budget: DwfxBudget, count = 1): void {
  budget.visuals += count;
  if (budget.visuals > MAX_DWFX_VISUALS) {
    throw new CadExpansionLimitError(`DWFx output exceeds the ${MAX_DWFX_VISUALS.toLocaleString('en-US')}-visual limit.`);
  }
}

function chargeSegments(budget: DwfxBudget, count: number): void {
  budget.segments += count;
  if (budget.segments > MAX_DWFX_PATH_SEGMENTS) {
    throw new CadExpansionLimitError(`DWFx output exceeds the ${MAX_DWFX_PATH_SEGMENTS.toLocaleString('en-US')}-segment limit.`);
  }
}

function fontGuidOf(face: PdfFontFace): string {
  const hex = createHash('sha256').update(face.data).digest('hex').slice(0, GUID_HEX_DIGITS).toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Tracks obfuscated OpenType fonts embedded into a DWFx package. */
class XpsFontTable {
  private readonly guids = new Map<PdfFontFace, string>();
  private readonly parts = new Map<string, Buffer>();
  private meter: TextMeter | null = null;
  private loaded = false;

  async ensureReady(): Promise<TextMeter> {
    if (!this.loaded) {
      await loadFontCoverageIndex();
      this.loaded = true;
    }
    if (this.meter === null) this.meter = new TextMeter();
    return this.meter;
  }

  register(face: PdfFontFace, pageResources: Set<string>): string {
    let guid = this.guids.get(face);
    if (guid === undefined) {
      guid = fontGuidOf(face);
      this.guids.set(face, guid);
    }
    const part = `Resources/Fonts/${guid}.odttf`;
    if (!this.parts.has(part)) {
      this.parts.set(part, obfuscateFont(face.data, guid));
    }
    pageResources.add(`/${part}`);
    return `/${part}${face.collectionFace ? `#${face.faceIndex}` : ''}`;
  }

  hasFonts(): boolean {
    return this.parts.size > 0;
  }

  writeTo(zip: ZipArchive): void {
    for (const [part, data] of this.parts) {
      zip.file(part, data, { compression: 'STORE' });
    }
  }
}

function xpsCap(cap: 'butt' | 'round' | 'square'): string {
  if (cap === 'round') return 'Round';
  if (cap === 'square') return 'Square';
  return 'Flat';
}

function xpsJoin(join: 'miter' | 'round' | 'bevel'): string {
  if (join === 'round') return 'Round';
  if (join === 'bevel') return 'Bevel';
  return 'Miter';
}

function xpsArcPair(cx: number, cy: number, r: number): string {
  return `M ${fmtDip(cx - r)},${fmtDip(cy)} A ${fmtDip(r)},${fmtDip(r)} 0 1 0 ${fmtDip(cx + r)},${fmtDip(cy)} A ${fmtDip(r)},${fmtDip(r)} 0 1 0 ${fmtDip(cx - r)},${fmtDip(cy)} Z`;
}

function dxfStrokeToFigure(stroke: DxfStroke, map: (p: Point) => Point, scale: number, budget: DwfxBudget): string | null {
  switch (stroke.kind) {
    case 'line': {
      const a = map(stroke.a);
      const b = map(stroke.b);
      chargeSegments(budget, 1);
      return `M ${fmtDip(a[0])},${fmtDip(a[1])} L ${fmtDip(b[0])},${fmtDip(b[1])}`;
    }
    case 'poly': {
      if (stroke.points.length < 2) return null;
      chargeSegments(budget, stroke.points.length - 1);
      const parts: string[] = [];
      for (let i = 0; i < stroke.points.length; i += 1) {
        const pt = map(stroke.points[i]);
        parts.push(`${i === 0 ? 'M' : 'L'} ${fmtDip(pt[0])},${fmtDip(pt[1])}`);
      }
      if (stroke.closed) parts.push('Z');
      return parts.join(' ');
    }
    case 'circle': {
      const r = assertFiniteDip(stroke.radius) * scale;
      if (!(r >= MIN_ARC_RADIUS_DIP)) return null;
      const c = map(stroke.centre);
      chargeSegments(budget, 2);
      return xpsArcPair(c[0], c[1], r);
    }
    case 'arc': {
      const r = assertFiniteDip(stroke.radius) * scale;
      const start = assertFiniteDip(stroke.start);
      const end = assertFiniteDip(stroke.end);
      if (!(r >= MIN_ARC_RADIUS_DIP)) return null;
      const sweep = end - start;
      if (!(sweep > 0)) return null;
      if (sweep >= NEAR_FULL_TURN) {
        const c = map(stroke.centre);
        chargeSegments(budget, 2);
        return xpsArcPair(c[0], c[1], r);
      }
      const at = (angle: number): Point => map([stroke.centre[0] + stroke.radius * Math.cos(angle), stroke.centre[1] + stroke.radius * Math.sin(angle)]);
      const from = at(start);
      const to = at(end);
      const large = sweep > Math.PI ? 1 : 0;
      chargeSegments(budget, 1);
      // Counter-clockwise in DXF y-up maps to counter-clockwise in XPS y-down (sweep flag 0).
      return `M ${fmtDip(from[0])},${fmtDip(from[1])} A ${fmtDip(r)},${fmtDip(r)} 0 ${large} 0 ${fmtDip(to[0])},${fmtDip(to[1])}`;
    }
  }
}

function buildTextTransform(x: number, y: number, rotationRad: number, scaleX = 1, shear = 0): string {
  // XPS RenderTransform maps (lx, ly) -> (m11*lx + m21*ly + offsetX, m12*lx + m22*ly + offsetY).
  const theta = -rotationRad;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  // Apply local scaleX and horizontal shear (skewX) before rotating by theta and translating to (x, y).
  const m11 = cos * scaleX;
  const m12 = sin * scaleX;
  const m21 = -cos * shear - sin;
  const m22 = -sin * shear + cos;
  return `${fmtMatrix(m11)},${fmtMatrix(m12)},${fmtMatrix(m21)},${fmtMatrix(m22)},${fmtDip(x)},${fmtDip(y)}`;
}

function emitGlyphsForLine(params: {
  text: string;
  sizeDip: number;
  x: number;
  y: number;
  rotationRad: number;
  anchor: DxfText['anchor'];
  scaleX: number;
  shear: number;
  fillHex: string;
  bold: boolean;
  italic: boolean;
  meter: TextMeter;
  fonts: XpsFontTable;
  pageResources: Set<string>;
  budget: DwfxBudget;
}): string[] {
  const clean = toDrawableText(params.text).replace(/\n/g, ' ');
  if (clean.trim() === '' || !(params.sizeDip > 0)) return [];
  let runs: ReturnType<TextMeter['place']>;
  try {
    const totalWidth = params.meter.width(clean, params.sizeDip);
    const startX = -ANCHOR_SHARE[params.anchor] * totalWidth;
    runs = params.meter.place(clean, startX, params.sizeDip);
  } catch {
    reportConversionWarning('Text of the drawing that no installed font can draw is left out of the DWFx.');
    return [];
  }
  const hasTransform = Math.abs(params.rotationRad) > 1e-5 || Math.abs(params.scaleX - 1) > 1e-4 || Math.abs(params.shear) > 1e-4;
  const sim = styleSimulation(params.bold, params.italic);
  const simAttr = sim === 'None' ? '' : ` StyleSimulations="${sim}"`;
  const elements: string[] = [];
  for (const run of runs) {
    if (run.text === '') continue;
    chargeVisual(params.budget);
    const fontUri = params.fonts.register(run.face, params.pageResources);
    if (hasTransform) {
      const transform = buildTextTransform(params.x, params.y, params.rotationRad, params.scaleX, params.shear);
      elements.push(
        `  <Glyphs Fill="${params.fillHex}" FontUri="${fontUri}" FontRenderingEmSize="${fmtDip(params.sizeDip)}"${simAttr} OriginX="${fmtDip(run.x)}" OriginY="0" RenderTransform="${transform}" UnicodeString="${escapeXpsUnicodeString(run.text)}"/>`
      );
    } else {
      elements.push(
        `  <Glyphs Fill="${params.fillHex}" FontUri="${fontUri}" FontRenderingEmSize="${fmtDip(params.sizeDip)}"${simAttr} OriginX="${fmtDip(params.x + run.x)}" OriginY="${fmtDip(params.y)}" UnicodeString="${escapeXpsUnicodeString(run.text)}"/>`
      );
    }
  }
  return elements;
}

function styleSimulation(bold: boolean, italic: boolean): string {
  if (bold && italic) return 'BoldItalicSimulation';
  if (bold) return 'BoldSimulation';
  if (italic) return 'ItalicSimulation';
  return 'None';
}

function flushDxfPathChunk(chunk: string[], body: string[], budget: DwfxBudget): void {
  if (chunk.length === 0) return;
  chargeVisual(budget);
  body.push(
    `  <Path Data="${chunk.join(' ')}" Stroke="${DXF_STROKE_COLOR}" StrokeThickness="${DXF_STROKE_DIP}" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round"/>`
  );
  chunk.length = 0;
}

async function buildDxfPage(drawing: DxfDrawing, title: string, fonts: XpsFontTable, budget: DwfxBudget): Promise<DwfxBuiltPage> {
  if (drawing.strokes.length === 0 && drawing.texts.length === 0) {
    throw new CadGeometryError('Cannot write DWFx: drawing contains no geometry or text.');
  }
  const { extents } = drawing;
  assertFiniteDip(extents.minX);
  assertFiniteDip(extents.minY);
  assertFiniteDip(extents.maxX);
  assertFiniteDip(extents.maxY);
  const width = Math.max(0, extents.maxX - extents.minX);
  const height = Math.max(0, extents.maxY - extents.minY);
  const longest = Math.max(width, height, 1e-6);
  const scale = DXF_LONG_SIDE_DIP / longest;
  const margin = DXF_LONG_SIDE_DIP * DXF_MARGIN_SHARE;
  const widthDip = clamp(width * scale + 2 * margin, MIN_PAGE_DIP, MAX_PAGE_DIP);
  const heightDip = clamp(height * scale + 2 * margin, MIN_PAGE_DIP, MAX_PAGE_DIP);
  const map = (p: Point): Point => [margin + (assertFiniteDip(p[0]) - extents.minX) * scale, margin + (extents.maxY - assertFiniteDip(p[1])) * scale];

  const body: string[] = [];
  const chunk: string[] = [];
  for (const stroke of drawing.strokes) {
    const figure = dxfStrokeToFigure(stroke, map, scale, budget);
    if (figure === null) continue;
    chunk.push(figure);
    if (chunk.length >= MAX_PATH_CHUNK_FIGURES) flushDxfPathChunk(chunk, body, budget);
  }
  flushDxfPathChunk(chunk, body, budget);

  const pageResources = new Set<string>();
  if (drawing.texts.length > 0) {
    const meter = await fonts.ensureReady();
    for (const text of drawing.texts) {
      const [baseX, baseY] = map(text.at);
      const rawHeight = assertFiniteDip(text.height);
      const rawRotation = assertFiniteDip(text.rotation);
      const widthFactor = assertFiniteDip(text.widthFactor ?? 1);
      if (text.fitLength !== undefined) assertFiniteDip(text.fitLength);
      const longestLine = text.lines.reduce((most, line) => Math.max(most, line.length), 0);
      const effectiveHeight =
        text.fitLength !== undefined && longestLine > 0
          ? Math.min(rawHeight, text.fitLength / (longestLine * TEXT_WIDTH_PER_CHARACTER))
          : rawHeight;
      const sizeDip = effectiveHeight * scale;
      const rotationRad = text.fitLength !== undefined ? 0 : rawRotation;
      text.lines.forEach((line, index) => {
        const drop = ((text.hangsFromTop ? 1 : 0) * effectiveHeight + index * effectiveHeight * MTEXT_LINE_PITCH) * scale;
        const px = baseX + drop * Math.sin(rotationRad);
        const py = baseY + drop * Math.cos(rotationRad);
        body.push(
          ...emitGlyphsForLine({
            text: line,
            sizeDip,
            x: px,
            y: py,
            rotationRad,
            anchor: text.anchor,
            scaleX: widthFactor,
            shear: 0,
            fillHex: DXF_TEXT_COLOR,
            bold: false,
            italic: false,
            meter,
            fonts,
            pageResources,
            budget,
          })
        );
      });
    }
  }

  if (budget.visuals === 0) {
    throw new CadGeometryError('Cannot write DWFx: drawing contains no drawable geometry or text.');
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<FixedPage Width="${fmtDip(widthDip)}" Height="${fmtDip(heightDip)}" xml:lang="en-US" xmlns="${XPS_NS}">\n${body.join('\n')}\n</FixedPage>`;
  return { name: title || 'Model', widthDip, heightDip, xml, requiredResources: [...pageResources] };
}

function commandsToXpsData(commands: readonly PathCommand[], page: SheetPage, dipScale: number, budget: DwfxBudget, fillRule?: 'even_odd' | 'nonzero'): string {
  if (commands.length === 0) return '';
  const parts: string[] = [];
  if (fillRule !== undefined) parts.push(fillRule === 'nonzero' ? 'F1' : 'F0');
  const mapPoint = (x: number, y: number): string => {
    const pt = toPage(page, { x, y });
    return `${fmtDip(pt.x * dipScale)},${fmtDip(pt.y * dipScale)}`;
  };
  let segments = 0;
  for (const cmd of commands) {
    switch (cmd.op) {
      case 'M':
        parts.push(`M ${mapPoint(cmd.x, cmd.y)}`);
        break;
      case 'L':
        segments += 1;
        parts.push(`L ${mapPoint(cmd.x, cmd.y)}`);
        break;
      case 'C':
        segments += 1;
        parts.push(`C ${mapPoint(cmd.x1, cmd.y1)} ${mapPoint(cmd.x2, cmd.y2)} ${mapPoint(cmd.x, cmd.y)}`);
        break;
      case 'Z':
        parts.push('Z');
        break;
    }
  }
  chargeSegments(budget, segments);
  return parts.join(' ');
}

function wrapXpsClips(content: string, clips: readonly NormalizedClip[], page: SheetPage, dipScale: number, budget: DwfxBudget): string {
  let wrapped = content;
  for (let i = clips.length - 1; i >= 0; i -= 1) {
    const clip = clips[i];
    const data = commandsToXpsData(figureCommands(clip.figures), page, dipScale, budget, clip.fillRule === 'nonzero' ? 'nonzero' : 'even_odd');
    if (data !== '') wrapped = `  <Canvas Clip="${data}">\n${wrapped}\n  </Canvas>`;
  }
  return wrapped;
}

class SheetDwfxBuilder {
  private readonly body: string[] = [];
  private readonly pageResources = new Set<string>();
  private readonly images: Array<{ path: string; data: Buffer }> = [];
  private run: { attrs: string; chunks: string[] } | null = null;
  private imageIndex = 0;

  constructor(
    private readonly page: SheetPage,
    private readonly dipScale: number,
    private readonly pageNum: number,
    private readonly fonts: XpsFontTable,
    private readonly budget: DwfxBudget
  ) {
    const [r, g, b] = page.background;
    if (r !== 255 || g !== 255 || b !== 255) {
      const w = fmtDip(page.widthPt * dipScale);
      const h = fmtDip(page.heightPt * dipScale);
      chargeVisual(budget);
      chargeSegments(budget, 3);
      this.body.push(`  <Path Data="M 0,0 L ${w},0 L ${w},${h} L 0,${h} Z" Fill="${argbHex(page.background)}"/>`);
    }
  }

  private flushRun(): void {
    if (this.run === null) return;
    chargeVisual(this.budget);
    this.body.push(`  <Path Data="${this.run.chunks.join(' ')}" ${this.run.attrs}/>`);
    this.run = null;
  }

  private strokeAttrs(stroke: NonNullable<ReturnType<typeof entityInk>['stroke']>, entity: NormalizedEntity): string[] {
    const widthPt = entity.geometry.kind === 'polymarker' ? Math.max(stroke.width, MARKER_HALF_SIZE_PT) : stroke.width;
    const thickness = Math.max(widthPt * this.dipScale, 0.25);
    const attrs = [
      `Stroke="${argbHex(stroke.color, stroke.alpha)}"`,
      `StrokeThickness="${fmtDip(thickness)}"`,
      `StrokeStartLineCap="${xpsCap(stroke.cap)}"`,
      `StrokeEndLineCap="${xpsCap(stroke.cap)}"`,
      `StrokeLineJoin="${xpsJoin(stroke.join)}"`,
    ];
    if (stroke.dash.length > 0) {
      const rawRatios = stroke.dash.map((v) => fmtDip(Math.max(0.01, (v * this.dipScale) / thickness)));
      // ECMA-388 §11.1.3 requires an even number of entries in StrokeDashArray.
      const ratios = rawRatios.length % 2 === 1 ? [...rawRatios, ...rawRatios] : rawRatios;
      attrs.push(`StrokeDashArray="${ratios.join(' ')}"`);
    }
    return attrs;
  }

  private addPathEntity(commands: readonly PathCommand[], entity: NormalizedEntity): void {
    const ink = entityInk(entity, this.page);
    if (ink.fill === null && ink.stroke === null) return;
    let fillRule: 'even_odd' | 'nonzero' | undefined;
    if (ink.fill !== null) fillRule = ink.fill.evenOdd ? 'even_odd' : 'nonzero';
    const data = commandsToXpsData(commands, this.page, this.dipScale, this.budget, fillRule);
    if (data === '') return;

    const attrs: string[] = [];
    if (ink.fill !== null) attrs.push(`Fill="${argbHex(ink.fill.color, ink.fill.alpha)}"`);
    if (ink.stroke !== null) attrs.push(...this.strokeAttrs(ink.stroke, entity));
    const attrText = attrs.join(' ');
    const clips = [...entity.clips, ...entity.localClips];
    const mergeable = clips.length === 0 && ink.fill === null && ink.stroke !== null && ink.stroke.alpha >= 1;
    if (mergeable) {
      if (this.run !== null && this.run.attrs === attrText && this.run.chunks.length < MAX_PATH_CHUNK_FIGURES) {
        this.run.chunks.push(data);
        return;
      }
      this.flushRun();
      this.run = { attrs: attrText, chunks: [data] };
      return;
    }
    this.flushRun();
    chargeVisual(this.budget);
    this.body.push(wrapXpsClips(`  <Path Data="${data}" ${attrText}/>`, clips, this.page, this.dipScale, this.budget));
  }

  private addGouraudParts(parts: readonly ColoredPart[], entity: NormalizedEntity): void {
    this.flushRun();
    const clips = [...entity.clips, ...entity.localClips];
    const strokeWidth = Math.max(entityInk(entity, this.page).stroke?.width ?? 0, HAIRLINE_PT) * this.dipScale;
    for (const part of parts) {
      const data = commandsToXpsData(part.commands, this.page, this.dipScale, this.budget, part.filled ? 'nonzero' : undefined);
      if (data === '') continue;
      chargeVisual(this.budget);
      const color = argbHex(part.color, part.alpha * entity.style.opacity);
      const el = part.filled
        ? `  <Path Data="${data}" Fill="${color}" Stroke="${color}" StrokeThickness="${fmtDip(0.3 * this.dipScale)}" StrokeLineJoin="Round"/>`
        : `  <Path Data="${data}" Stroke="${color}" StrokeThickness="${fmtDip(strokeWidth)}"/>`;
      this.body.push(wrapXpsClips(el, clips, this.page, this.dipScale, this.budget));
    }
  }

  private async addTextEntity(entity: NormalizedEntity): Promise<void> {
    if (entity.glyphOutline !== null) {
      if (entity.glyphOutline.length > 0) {
        this.addPathEntity(figureCommands(entity.glyphOutline), {
          ...entity,
          geometry: { kind: 'path', fillRule: 'nonzero', figures: entity.glyphOutline },
        });
      }
      return;
    }
    this.flushRun();
    const layout = fitWhipText(entity, this.page, (text, heightPt, bold, italic) => measureHelveticaWidthPt(text, heightPt, bold, italic));
    if (layout === null) return;
    const at = toPage(this.page, layout.position);
    const ink = entityInk(entity, this.page);
    const chosen = ink.fill ?? ink.stroke;
    const fillHex = argbHex(chosen?.color ?? [0, 0, 0], chosen?.alpha ?? 1);
    const meter = await this.fonts.ensureReady();
    const glyphs = emitGlyphsForLine({
      text: layout.text,
      sizeDip: layout.heightPt * this.dipScale,
      x: at.x * this.dipScale,
      y: at.y * this.dipScale,
      rotationRad: (layout.rotationDeg * Math.PI) / 180,
      anchor: 'start',
      scaleX: layout.scaleX,
      shear: layout.shear,
      fillHex,
      bold: layout.bold,
      italic: layout.italic,
      meter,
      fonts: this.fonts,
      pageResources: this.pageResources,
      budget: this.budget,
    });
    const clips = [...entity.clips, ...entity.localClips];
    for (const el of glyphs) {
      this.body.push(wrapXpsClips(el, clips, this.page, this.dipScale, this.budget));
    }
  }

  private async addImageEntity(entity: NormalizedEntity): Promise<void> {
    if (entity.geometry.kind !== 'image') return;
    this.flushRun();
    const rawPng = await imageToPng(entity.geometry.image);
    if (rawPng === null) {
      reportConversionWarning('An unsupported raster picture of the sheet could not be embedded in the DWFx.');
      return;
    }
    const png = withPngDensity96(rawPng);
    const imgWidth = png.readUInt32BE(16);
    const imgHeight = png.readUInt32BE(20);
    if (!(imgWidth > 0 && imgHeight > 0)) return;
    this.imageIndex += 1;
    const imgPart = `Documents/1/Resources/Images/img-${this.pageNum}-${this.imageIndex}.png`;
    this.images.push({ path: imgPart, data: png });
    this.pageResources.add(`/${imgPart}`);

    const first = toPage(this.page, entity.geometry.image.min);
    const second = toPage(this.page, entity.geometry.image.max);
    const x = Math.min(first.x, second.x) * this.dipScale;
    const y = Math.min(first.y, second.y) * this.dipScale;
    const w = Math.abs(second.x - first.x) * this.dipScale;
    const h = Math.abs(second.y - first.y) * this.dipScale;
    if (!(w > 0 && h > 0)) return;

    chargeVisual(this.budget);
    chargeSegments(this.budget, 3);
    const opacityAttr = entity.style.opacity < 1 ? ` Opacity="${fmtMatrix(entity.style.opacity)}"` : '';
    const el = [
      `  <Path Data="M ${fmtDip(x)},${fmtDip(y)} L ${fmtDip(x + w)},${fmtDip(y)} L ${fmtDip(x + w)},${fmtDip(y + h)} L ${fmtDip(x)},${fmtDip(y + h)} Z"${opacityAttr}>`,
      `    <Path.Fill><ImageBrush ImageSource="/${imgPart}" Viewbox="0,0,${imgWidth},${imgHeight}" ViewboxUnits="Absolute" Viewport="${fmtDip(x)},${fmtDip(y)},${fmtDip(w)},${fmtDip(h)}" ViewportUnits="Absolute"/></Path.Fill>`,
      '  </Path>',
    ].join('\n');
    const clips = [...entity.clips, ...entity.localClips];
    this.body.push(wrapXpsClips(el, clips, this.page, this.dipScale, this.budget));
  }

  async add(entity: NormalizedEntity): Promise<void> {
    if (!entity.style.visible) return;
    const geometry = entity.geometry;
    if (geometry.kind === 'text') {
      await this.addTextEntity(entity);
      return;
    }
    if (geometry.kind === 'image') {
      await this.addImageEntity(entity);
      return;
    }
    const gouraud = gouraudParts(geometry);
    if (gouraud !== null) {
      this.addGouraudParts(gouraud, entity);
      return;
    }
    const commands = geometryCommands(geometry);
    if (commands !== null && commands.length > 0) this.addPathEntity(commands, entity);
  }

  finish(name: string, widthDip: number, heightDip: number): { page: DwfxBuiltPage; images: Array<{ path: string; data: Buffer }> } {
    this.flushRun();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<FixedPage Width="${fmtDip(widthDip)}" Height="${fmtDip(heightDip)}" xml:lang="en-US" xmlns="${XPS_NS}">\n${this.body.join('\n')}\n</FixedPage>`;
    return {
      page: { name, widthDip, heightDip, xml, requiredResources: [...this.pageResources] },
      images: this.images,
    };
  }
}

async function packageDwfx(
  pages: readonly DwfxBuiltPage[],
  fonts: XpsFontTable,
  images: ReadonlyArray<{ path: string; data: Buffer }>,
  title: string
): Promise<Buffer> {
  const zip = new ZipArchive();
  const hasImages = images.length > 0;
  const contentTypeDefaults = [
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>',
    '  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>',
    '  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>',
    `  <Default Extension="dwfseq" ContentType="${DWFX_DOC_SEQ_CONTENT_TYPE}"/>`,
    '  <Default Extension="xml" ContentType="text/xml"/>',
  ];
  if (fonts.hasFonts()) contentTypeDefaults.push(`  <Default Extension="odttf" ContentType="${FONT_CONTENT_TYPE}"/>`);
  if (hasImages) contentTypeDefaults.push('  <Default Extension="png" ContentType="image/png"/>');

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="${OPC_CT_NS}">
${contentTypeDefaults.join('\n')}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${OPC_RELS_NS}">
  <Relationship Id="rId1" Type="${FIXED_REP_REL}" Target="/FixedDocumentSequence.fdseq"/>
  <Relationship Id="rId2" Type="${DWFX_DOC_SEQ_REL}" Target="/DWFDocumentSequence.dwfseq"/>
  <Relationship Id="rId3" Type="${CORE_PROPS_REL}" Target="/docProps/core.xml"/>
</Relationships>`
  );

  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXmlAttr(title)}</dc:title></cp:coreProperties>`
  );

  const sectionXml = pages
    .map(
      (page, idx) =>
        `    <dwf:Section type="com.autodesk.dwf.ePlot" name="sheet_${idx + 1}" title="${escapeXmlAttr(page.name)}"><dwf:Toc><dwf:Resource role="xps fixed page" mime="application/vnd.ms-package.xps-fixedpage+xml" href="/Documents/1/Pages/${idx + 1}.fpage"/></dwf:Toc></dwf:Section>`
    )
    .join('\n');

  zip.file(
    'DWFDocumentSequence.dwfseq',
    `<?xml version="1.0" encoding="UTF-8"?>
<DWFDocumentSequence xmlns="${DWFX_DOC_SEQ_NS}">
  <ManifestReference Source="/dwf/manifest.xml"/>
</DWFDocumentSequence>`
  );
  zip.file(
    '_rels/DWFDocumentSequence.dwfseq.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${OPC_RELS_NS}">
  <Relationship Id="rId1" Type="${DWFX_DOC_REL}" Target="/dwf/manifest.xml"/>
</Relationships>`
  );
  zip.file(
    'dwf/manifest.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0">
  <dwf:Interfaces>
    <dwf:Interface objectId="${EPLOT_INTERFACE_ID}" name="ePlot"/>
  </dwf:Interfaces>
  <dwf:Sections>
${sectionXml}
  </dwf:Sections>
</dwf:Manifest>`
  );

  zip.file(
    'FixedDocumentSequence.fdseq',
    `<?xml version="1.0" encoding="UTF-8"?>
<FixedDocumentSequence xmlns="${XPS_NS}">
  <DocumentReference Source="/Documents/1/FixedDocument.fdoc"/>
</FixedDocumentSequence>`
  );
  zip.file(
    '_rels/FixedDocumentSequence.fdseq.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="${OPC_RELS_NS}">
  <Relationship Id="rId1" Type="${FIXED_REP_REL}" Target="/Documents/1/FixedDocument.fdoc"/>
</Relationships>`
  );

  const pageEntries = pages.map((_, idx) => `  <PageContent Source="Pages/${idx + 1}.fpage"/>`).join('\n');
  const fdocRels = pages
    .map((_, idx) => `  <Relationship Id="rId${idx + 1}" Type="${REQUIRED_RESOURCE_REL}" Target="Pages/${idx + 1}.fpage"/>`)
    .join('\n');
  zip.file(
    'Documents/1/FixedDocument.fdoc',
    `<?xml version="1.0" encoding="UTF-8"?>\n<FixedDocument xmlns="${XPS_NS}">\n${pageEntries}\n</FixedDocument>`
  );
  zip.file(
    'Documents/1/_rels/FixedDocument.fdoc.rels',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="${OPC_RELS_NS}">\n${fdocRels}\n</Relationships>`
  );

  fonts.writeTo(zip);
  for (const image of images) zip.file(image.path, image.data, { compression: 'STORE' });

  pages.forEach((page, idx) => {
    const num = idx + 1;
    zip.file(`Documents/1/Pages/${num}.fpage`, page.xml);
    if (page.requiredResources.length > 0) {
      const rels = page.requiredResources
        .map((target, rIdx) => `  <Relationship Id="rRes${rIdx + 1}" Type="${REQUIRED_RESOURCE_REL}" Target="${escapeXmlAttr(target)}"/>`)
        .join('\n');
      zip.file(
        `Documents/1/Pages/_rels/${num}.fpage.rels`,
        `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="${OPC_RELS_NS}">\n${rels}\n</Relationships>`
      );
    }
  });

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Encodes a parsed 2D DXF drawing as a DWFx (ECMA-388 OpenXPS / OPC) package. */
export async function dxfDrawingToDwfx(drawing: DxfDrawing, title = 'Model'): Promise<Buffer> {
  const fonts = new XpsFontTable();
  const budget: DwfxBudget = { visuals: 0, segments: 0 };
  const page = await buildDxfPage(drawing, title, fonts, budget);
  return packageDwfx([page], fonts, [], title);
}

/** Encodes one or more normalized DWF sheets as a DWFx (ECMA-388 OpenXPS / OPC) package. */
export async function sheetsToDwfx(
  sheets: Iterable<NormalizedSheet> | AsyncIterable<NormalizedSheet>,
  title = 'Drawing'
): Promise<Buffer> {
  const fonts = new XpsFontTable();
  const budget: DwfxBudget = { visuals: 0, segments: 0 };
  const builtPages: DwfxBuiltPage[] = [];
  const allImages: Array<{ path: string; data: Buffer }> = [];

  for await (const sheet of sheets) {
    if (builtPages.length >= MAX_DWFX_SHEETS) {
      throw new CadExpansionLimitError(`DWFx output exceeds the ${MAX_DWFX_SHEETS}-sheet limit.`);
    }
    const page = sheetPage(sheet);
    const rawW = Math.max(page.widthPt * DIP_PER_POINT, MIN_PAGE_DIP);
    const rawH = Math.max(page.heightPt * DIP_PER_POINT, MIN_PAGE_DIP);
    const shrink = Math.min(1, MAX_PAGE_DIP / Math.max(rawW, rawH));
    const widthDip = clamp(rawW * shrink, MIN_PAGE_DIP, MAX_PAGE_DIP);
    const heightDip = clamp(rawH * shrink, MIN_PAGE_DIP, MAX_PAGE_DIP);
    const builder = new SheetDwfxBuilder(page, DIP_PER_POINT * shrink, builtPages.length + 1, fonts, budget);
    for (const entity of sheet.entities) await builder.add(entity);
    const finished = builder.finish(sheet.name || `Sheet ${builtPages.length + 1}`, widthDip, heightDip);
    builtPages.push(finished.page);
    allImages.push(...finished.images);
  }

  if (builtPages.length === 0) {
    throw new UnprocessableCadInputError('Cannot write DWFx: source contains no 2D sheet.');
  }
  return packageDwfx(builtPages, fonts, allImages, title);
}
