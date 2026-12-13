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
  mulAffine,
  padGradientStops,
  pageBrushMatrix,
  sheetPage,
  toPage,
  translateAffine,
  type ColoredPart,
  type PathCommand,
  type Rgb,
  type SheetPage,
} from './cad-dwf-paths';
import { imageBytesToPng, imageToPng } from './cad-dwf-images';
import { escapeXmlQuoted as escapeXml } from '../text/escape';
import type {
  Affine2D,
  NormalizedBrush,
  NormalizedClip,
  NormalizedEntity,
  NormalizedGradientStop,
  NormalizedLinearGradientBrush,
  NormalizedRadialGradientBrush,
  NormalizedSheet,
} from './vendor/ezdwf/normalized';

/**
 * A sheet of a DWF file as an SVG document with the colours, pen widths, fills, text and pictures the file states (entry 524 of
 * docs/policy-decisions.md). Every value written is a number or an escaped string and every colour a `#rrggbb` triple, so the document needs no
 * pass through the general sanitizer.
 */

/** The longest side of the declared size of the SVG of a large sheet, in user units: at 300 dpi it renders at about 4,000 pixels. */
export const SVG_MAX_LONG_SIDE = 960;
const FONT_FAMILY = 'Helvetica, Arial, sans-serif';
/** The share of the font height that an em of W2D text is: the height of a W2D font is the height of a capital with its descender. */
const TEXT_EM_SHARE = 1;

const hex = (color: Rgb): string => `#${color.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')).join('')}`;

function num(value: number): string {
  const text = value.toFixed(2);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

function numPrecise(value: number): string {
  const rounded = Math.abs(value) < 1e-9 ? 0 : value;
  const text = rounded.toFixed(6);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

function matrixAttr(matrix: Affine2D): string {
  return `matrix(${numPrecise(matrix.a)} ${numPrecise(matrix.b)} ${numPrecise(matrix.c)} ${numPrecise(matrix.d)} ${numPrecise(matrix.e)} ${numPrecise(matrix.f)})`;
}

const VISUAL_SHEET_PAGE: SheetPage = {
  minX: 0,
  minY: 0,
  maxX: 0,
  maxY: 0,
  scale: 1,
  widthPt: 1,
  heightPt: 1,
  background: [255, 255, 255],
  paper: true,
};

function hasNonSolidBrush(brush: NormalizedBrush | null): brush is Exclude<NormalizedBrush, { kind: 'solid' } | { kind: 'unsupported' }> {
  return brush !== null && brush.kind !== 'solid' && brush.kind !== 'unsupported';
}

function stopTags(stops: readonly NormalizedGradientStop[], brushOpacity: number): string {
  return padGradientStops(stops)
    .map((stop) => {
      const opacity = (stop.color[3] / 255) * brushOpacity;
      return `<stop offset="${numPrecise(stop.offset)}" stop-color="${hex([stop.color[0], stop.color[1], stop.color[2]])}"${opacity < 1 ? ` stop-opacity="${numPrecise(opacity)}"` : ''}/>`;
    })
    .join('');
}

interface SvgSharedDefs {
  defs: string[];
  nextId: number;
  clipIds: Map<string, string>;
}

type SvgBrushPaint =
  | { kind: 'url'; id: string }
  | { kind: 'single_tile'; tileSvg: string; matrix: Affine2D; vpWidth: number; vpHeight: number; opacity: number };

export function commandsToPathData(commands: readonly PathCommand[], page: SheetPage, userScale: number): string {
  const parts: string[] = [];
  const mapPoint = (x: number, y: number): string => {
    const point = toPage(page, { x, y });
    return `${num(point.x * userScale)} ${num(point.y * userScale)}`;
  };
  for (const command of commands) {
    switch (command.op) {
      case 'M':
        parts.push(`M${mapPoint(command.x, command.y)}`);
        break;
      case 'L':
        parts.push(`L${mapPoint(command.x, command.y)}`);
        break;
      case 'C':
        parts.push(`C${mapPoint(command.x1, command.y1)} ${mapPoint(command.x2, command.y2)} ${mapPoint(command.x, command.y)}`);
        break;
      case 'Z':
        parts.push('Z');
        break;
    }
  }
  return parts.join('');
}

export interface DwfSvg {
  svg: string;
  /** The declared size of the document in user units (pixels at 72 dpi). */
  width: number;
  height: number;
}

class SvgBuilder {
  private readonly shared: SvgSharedDefs;
  private readonly body: string[] = [];
  private run: { style: string; data: string[] } | null = null;

  constructor(
    private readonly page: SheetPage,
    private readonly userScale: number,
    shared?: SvgSharedDefs
  ) {
    this.shared = shared ?? { defs: [], nextId: 1, clipIds: new Map() };
  }

  private allocId(prefix: string): string {
    const id = `${prefix}${this.shared.nextId}`;
    this.shared.nextId += 1;
    return id;
  }

  private clipId(clip: NormalizedClip): string {
    const data = commandsToPathData(figureCommands(clip.figures), this.page, this.userScale);
    const key = `${clip.fillRule}|${data}`;
    const known = this.shared.clipIds.get(key);
    if (known !== undefined) return known;
    const id = `c${this.shared.clipIds.size + 1}`;
    this.shared.clipIds.set(key, id);
    this.shared.defs.push(`<clipPath id="${id}"><path clip-rule="${clip.fillRule === 'nonzero' ? 'nonzero' : 'evenodd'}" d="${data}"/></clipPath>`);
    return id;
  }

  private pathClipId(data: string, fillRule: 'nonzero' | 'evenodd'): string {
    const key = `${fillRule}|${data}`;
    const known = this.shared.clipIds.get(key);
    if (known !== undefined) return known;
    const id = `c${this.shared.clipIds.size + 1}`;
    this.shared.clipIds.set(key, id);
    this.shared.defs.push(`<clipPath id="${id}"><path clip-rule="${fillRule}" d="${data}"/></clipPath>`);
    return id;
  }

  private rectClipId(width: number, height: number): string {
    const w = numPrecise(width);
    const h = numPrecise(height);
    const key = `rect|${w}|${h}`;
    const known = this.shared.clipIds.get(key);
    if (known !== undefined) return known;
    const id = `c${this.shared.clipIds.size + 1}`;
    this.shared.clipIds.set(key, id);
    this.shared.defs.push(`<clipPath id="${id}"><rect x="0" y="0" width="${w}" height="${h}"/></clipPath>`);
    return id;
  }

  private wrap(entity: NormalizedEntity, content: string): string {
    let wrapped = content;
    for (const clip of [...entity.localClips].reverse()) wrapped = `<g clip-path="url(#${this.clipId(clip)})">${wrapped}</g>`;
    for (const clip of [...entity.clips].reverse()) wrapped = `<g clip-path="url(#${this.clipId(clip)})">${wrapped}</g>`;
    return wrapped;
  }

  private linearGradientDef(brush: NormalizedLinearGradientBrush): SvgBrushPaint {
    const id = this.allocId('lg');
    const isRelative = brush.mappingMode === 'relative';
    const units = isRelative ? 'objectBoundingBox' : 'userSpaceOnUse';
    const transformAttr = isRelative ? '' : ` gradientTransform="${matrixAttr(pageBrushMatrix(brush.transform, this.page, this.userScale))}"`;
    const spreadAttr = brush.spreadMethod !== 'pad' ? ` spreadMethod="${brush.spreadMethod}"` : '';
    const interpAttr = brush.colorInterpolationMode === 'scrgb' ? ' color-interpolation="linearRGB"' : '';
    this.shared.defs.push(
      `<linearGradient id="${id}" gradientUnits="${units}" x1="${numPrecise(brush.startPoint.x)}" y1="${numPrecise(brush.startPoint.y)}" x2="${numPrecise(brush.endPoint.x)}" y2="${numPrecise(brush.endPoint.y)}"${transformAttr}${spreadAttr}${interpAttr}>${stopTags(brush.stops, brush.opacity)}</linearGradient>`
    );
    return { kind: 'url', id };
  }

  private radialGradientDef(brush: NormalizedRadialGradientBrush): SvgBrushPaint {
    const id = this.allocId('rg');
    const rx = Math.max(Math.abs(brush.radiusX), 1e-6);
    const ry = Math.max(Math.abs(brush.radiusY), 1e-6);
    let fx = (brush.gradientOrigin.x - brush.center.x) / rx;
    let fy = (brush.gradientOrigin.y - brush.center.y) / ry;
    const fDist = Math.hypot(fx, fy);
    if (fDist >= 0.999) {
      const factor = 0.999 / fDist;
      fx *= factor;
      fy *= factor;
    }
    const ellipse: Affine2D = { a: rx, b: 0, c: 0, d: ry, e: brush.center.x, f: brush.center.y };
    const isRelative = brush.mappingMode === 'relative';
    const units = isRelative ? 'objectBoundingBox' : 'userSpaceOnUse';
    const gradientMatrix = isRelative ? ellipse : mulAffine(pageBrushMatrix(brush.transform, this.page, this.userScale), ellipse);
    const spreadAttr = brush.spreadMethod !== 'pad' ? ` spreadMethod="${brush.spreadMethod}"` : '';
    const interpAttr = brush.colorInterpolationMode === 'scrgb' ? ' color-interpolation="linearRGB"' : '';
    this.shared.defs.push(
      `<radialGradient id="${id}" gradientUnits="${units}" cx="0" cy="0" r="1" fx="${numPrecise(fx)}" fy="${numPrecise(fy)}" gradientTransform="${matrixAttr(gradientMatrix)}"${spreadAttr}${interpAttr}>${stopTags(brush.stops, brush.opacity)}</radialGradient>`
    );
    return { kind: 'url', id };
  }

  private tilePaint(
    tileSvg: string,
    viewport: readonly [number, number, number, number],
    tileModeRaw: string | null,
    transform: Affine2D,
    brushOpacity: number
  ): SvgBrushPaint | null {
    const [vpx, vpy, vpw, vph] = viewport;
    if (!(vpw > 0 && vph > 0)) return null;
    const clippedTile = `<g clip-path="url(#${this.rectClipId(vpw, vph)})">${tileSvg}</g>`;
    const fullMatrix = mulAffine(pageBrushMatrix(transform, this.page, this.userScale), translateAffine(vpx, vpy));
    const tileMode = (tileModeRaw ?? 'None').toLowerCase();
    if (tileMode === 'none') {
      return { kind: 'single_tile', tileSvg: clippedTile, matrix: fullMatrix, vpWidth: vpw, vpHeight: vph, opacity: brushOpacity };
    }
    const flipX = tileMode === 'flipx' || tileMode === 'flipxy';
    const flipY = tileMode === 'flipy' || tileMode === 'flipxy';
    const cellW = flipX ? vpw * 2 : vpw;
    const cellH = flipY ? vph * 2 : vph;
    const tiles: string[] = [clippedTile];
    if (flipX) tiles.push(`<g transform="translate(${numPrecise(vpw * 2)} 0) scale(-1 1)">${clippedTile}</g>`);
    if (flipY) tiles.push(`<g transform="translate(0 ${numPrecise(vph * 2)}) scale(1 -1)">${clippedTile}</g>`);
    if (flipX && flipY) tiles.push(`<g transform="translate(${numPrecise(vpw * 2)} ${numPrecise(vph * 2)}) scale(-1 -1)">${clippedTile}</g>`);
    const content = brushOpacity < 1 ? `<g opacity="${numPrecise(brushOpacity)}">${tiles.join('')}</g>` : tiles.join('');
    const id = this.allocId('pat');
    this.shared.defs.push(
      `<pattern id="${id}" patternUnits="userSpaceOnUse" x="0" y="0" width="${numPrecise(cellW)}" height="${numPrecise(cellH)}" patternTransform="${matrixAttr(fullMatrix)}">${content}</pattern>`
    );
    return { kind: 'url', id };
  }

  private async brushPaint(brush: NormalizedBrush): Promise<SvgBrushPaint | null> {
    switch (brush.kind) {
      case 'linear_gradient':
        return this.linearGradientDef(brush.brush);
      case 'radial_gradient':
        return this.radialGradientDef(brush.brush);
      case 'image': {
        const info = brush.brush;
        const png = await imageBytesToPng(info.data);
        if (png === null) return null;
        const [vbx, vby, vbw, vbh] = info.viewbox ?? [0, 0, info.physicalSizeDip?.[0] ?? 1, info.physicalSizeDip?.[1] ?? 1];
        const viewport = info.sourceViewport ?? [0, 0, info.physicalSizeDip?.[0] ?? vbw, info.physicalSizeDip?.[1] ?? vbh];
        const [imgW, imgH] = info.physicalSizeDip ?? [vbw, vbh];
        if (!(vbw > 0 && vbh > 0 && viewport[2] > 0 && viewport[3] > 0)) return null;
        const sx = viewport[2] / vbw;
        const sy = viewport[3] / vbh;
        const tileSvg = `<image x="${numPrecise(-vbx * sx)}" y="${numPrecise(-vby * sy)}" width="${numPrecise(imgW * sx)}" height="${numPrecise(imgH * sy)}" preserveAspectRatio="none" href="data:image/png;base64,${png.toString('base64')}"/>`;
        return this.tilePaint(tileSvg, viewport, info.tileMode, info.transform, info.opacity);
      }
      case 'visual': {
        const info = brush.brush;
        const [vbx, vby, vbw, vbh] = info.viewbox;
        if (!(vbw > 0 && vbh > 0 && info.viewport[2] > 0 && info.viewport[3] > 0)) return null;
        const child = new SvgBuilder(VISUAL_SHEET_PAGE, 1, this.shared);
        for (const entity of info.entities) await child.add(entity);
        child.flushRun();
        const sx = info.viewport[2] / vbw;
        const sy = info.viewport[3] / vbh;
        const tileSvg = `<g transform="translate(${numPrecise(-vbx * sx)} ${numPrecise(-vby * sy)}) scale(${numPrecise(sx)} ${numPrecise(sy)})">${child.body.join('\n')}</g>`;
        return this.tilePaint(tileSvg, info.viewport, info.tileMode, info.transform, info.opacity);
      }
      case 'solid':
      case 'unsupported':
        return null;
    }
  }

  private solidStrokeAttributes(ink: NonNullable<ReturnType<typeof entityInk>['stroke']>, entity: NormalizedEntity, includeColor = true): string[] {
    const scale = this.userScale;
    const width = entity.geometry.kind === 'polymarker' ? Math.max(ink.width, MARKER_HALF_SIZE_PT) : ink.width;
    const attributes: string[] = [];
    if (includeColor) {
      attributes.push(`stroke="${hex(ink.color)}"`);
      if (ink.alpha < 1) attributes.push(`stroke-opacity="${num(ink.alpha)}"`);
    }
    attributes.push(`stroke-width="${num(width * scale)}"`, `stroke-linecap="${ink.cap}"`, `stroke-linejoin="${ink.join}"`);
    if (ink.dash.length > 0) attributes.push(`stroke-dasharray="${ink.dash.map((value) => num(value * scale)).join(' ')}"`);
    return attributes;
  }

  private pathParts(commands: readonly PathCommand[], entity: NormalizedEntity): { data: string; style: string } {
    const ink = entityInk(entity, this.page);
    const scale = this.userScale;
    const attributes: string[] = [];
    if (ink.fill !== null) {
      attributes.push(`fill="${hex(ink.fill.color)}"`);
      if (ink.fill.alpha < 1) attributes.push(`fill-opacity="${num(ink.fill.alpha)}"`);
      if (ink.fill.evenOdd) attributes.push('fill-rule="evenodd"');
    } else {
      attributes.push('fill="none"');
    }
    if (ink.stroke !== null) attributes.push(...this.solidStrokeAttributes(ink.stroke, entity));
    return { data: commandsToPathData(commands, this.page, scale), style: attributes.join(' ') };
  }

  /** The element of a pending run of paths that share one pen and have no fill: one `<path>` with the data of all of them. */
  private flushRun(): void {
    if (this.run === null) return;
    this.body.push(`<path d="${this.run.data.join('')}" ${this.run.style}/>`);
    this.run = null;
  }

  /** Adds a stroked path to the run it continues, or starts a new run: a drawing of 47,000 lines in a few pens is a few hundred elements, not 47,000. */
  private async addPath(commands: readonly PathCommand[], entity: NormalizedEntity): Promise<void> {
    const ink = entityInk(entity, this.page);
    if (hasNonSolidBrush(ink.fillBrush) || hasNonSolidBrush(ink.strokeBrush)) {
      await this.addBrushedPath(commands, entity, ink);
      return;
    }
    const parts = this.pathParts(commands, entity);
    const mergeable = entity.clips.length === 0 && entity.localClips.length === 0 && parts.style.includes('fill="none"') && !parts.style.includes('stroke-opacity');
    if (!mergeable) {
      this.flushRun();
      this.body.push(this.wrap(entity, `<path d="${parts.data}" ${parts.style}/>`));
      return;
    }
    if (this.run !== null && this.run.style === parts.style) {
      this.run.data.push(parts.data);
      return;
    }
    this.flushRun();
    this.run = { style: parts.style, data: [parts.data] };
  }

  private singleTileElement(clipAttr: string, tile: Extract<SvgBrushPaint, { kind: 'single_tile' }>, entityOpacity: number): string {
    const alpha = tile.opacity * entityOpacity;
    const inner = `<g transform="${matrixAttr(tile.matrix)}">${tile.tileSvg}</g>`;
    const content = alpha < 1 ? `<g opacity="${numPrecise(alpha)}">${inner}</g>` : inner;
    return `<g ${clipAttr}>${content}</g>`;
  }

  private async addBrushedPath(commands: readonly PathCommand[], entity: NormalizedEntity, ink: ReturnType<typeof entityInk>): Promise<void> {
    this.flushRun();
    const data = commandsToPathData(commands, this.page, this.userScale);
    const fillPaint = hasNonSolidBrush(ink.fillBrush) ? await this.brushPaint(ink.fillBrush) : null;
    const strokePaint = hasNonSolidBrush(ink.strokeBrush) ? await this.brushPaint(ink.strokeBrush) : null;
    const fillRule = ink.fill?.evenOdd ? 'evenodd' : 'nonzero';
    const pieces: string[] = [];

    if (fillPaint !== null && fillPaint.kind === 'single_tile') {
      const clipId = this.pathClipId(data, fillRule);
      pieces.push(this.singleTileElement(`clip-path="url(#${clipId})"`, fillPaint, entity.style.opacity));
    }

    const attrs: string[] = [];
    if (fillPaint !== null && fillPaint.kind === 'url') {
      attrs.push(`fill="url(#${fillPaint.id})"`);
      if (entity.style.opacity < 1) attrs.push(`fill-opacity="${numPrecise(entity.style.opacity)}"`);
      if (ink.fill?.evenOdd) attrs.push('fill-rule="evenodd"');
    } else if (!hasNonSolidBrush(ink.fillBrush) && ink.fill !== null) {
      attrs.push(`fill="${hex(ink.fill.color)}"`);
      if (ink.fill.alpha < 1) attrs.push(`fill-opacity="${num(ink.fill.alpha)}"`);
      if (ink.fill.evenOdd) attrs.push('fill-rule="evenodd"');
    } else {
      attrs.push('fill="none"');
    }

    let maskStrokeTile: Extract<SvgBrushPaint, { kind: 'single_tile' }> | null = null;
    if (ink.stroke !== null) {
      if (strokePaint !== null && strokePaint.kind === 'url') {
        attrs.push(`stroke="url(#${strokePaint.id})"`);
        if (entity.style.opacity < 1) attrs.push(`stroke-opacity="${numPrecise(entity.style.opacity)}"`);
        attrs.push(...this.solidStrokeAttributes(ink.stroke, entity, false));
      } else if (strokePaint !== null && strokePaint.kind === 'single_tile') {
        maskStrokeTile = strokePaint;
      } else {
        attrs.push(...this.solidStrokeAttributes(ink.stroke, entity, true));
      }
    }

    if (attrs.some((attr) => attr !== 'fill="none"')) {
      pieces.push(`<path d="${data}" ${attrs.join(' ')}/>`);
    }
    if (maskStrokeTile !== null && ink.stroke !== null) {
      const maskId = this.allocId('m');
      const strokeAttrs = this.solidStrokeAttributes(ink.stroke, entity, false).join(' ');
      this.shared.defs.push(`<mask id="${maskId}"><path d="${data}" fill="none" stroke="#ffffff" ${strokeAttrs}/></mask>`);
      pieces.push(this.singleTileElement(`mask="url(#${maskId})"`, maskStrokeTile, entity.style.opacity));
    }
    if (pieces.length > 0) this.body.push(this.wrap(entity, pieces.join('')));
  }

  private gouraudElement(part: ColoredPart, entity: NormalizedEntity): string {
    const data = commandsToPathData(part.commands, this.page, this.userScale);
    const opacity = part.alpha * entity.style.opacity;
    if (part.filled) return `<path d="${data}" fill="${hex(part.color)}"${opacity < 1 ? ` fill-opacity="${num(opacity)}"` : ''} stroke="${hex(part.color)}" stroke-width="${num(0.3 * this.userScale)}" stroke-linejoin="round"/>`;
    const width = Math.max(entityInk(entity, this.page).stroke?.width ?? 0, HAIRLINE_PT) * this.userScale;
    return `<path d="${data}" fill="none" stroke="${hex(part.color)}" stroke-width="${num(width)}"${opacity < 1 ? ` stroke-opacity="${num(opacity)}"` : ''}/>`;
  }

  private async textElement(entity: NormalizedEntity): Promise<string | null> {
    const layout = fitWhipText(entity, this.page, (text, heightPt, bold, italic) => measureHelveticaWidthPt(text, heightPt, bold, italic));
    if (layout === null) return null;
    const at = toPage(this.page, layout.position);
    const textInk = entityInk(entity, this.page);
    const color = (textInk.fill ?? textInk.stroke)?.color ?? [0, 0, 0];
    const alpha = (textInk.fill ?? textInk.stroke)?.alpha ?? 1;
    let fillAttr = `fill="${hex(color)}"${alpha < 1 ? ` fill-opacity="${numPrecise(alpha)}"` : ''}`;
    if (hasNonSolidBrush(textInk.fillBrush)) {
      const paint = await this.brushPaint(textInk.fillBrush);
      if (paint !== null && paint.kind === 'url') {
        fillAttr = `fill="url(#${paint.id})"${entity.style.opacity < 1 ? ` fill-opacity="${numPrecise(entity.style.opacity)}"` : ''}`;
      }
    }
    const x = at.x * this.userScale;
    const y = at.y * this.userScale;
    const transforms: string[] = [];
    const hasRotation = Math.abs(layout.rotationDeg) > 1e-4;
    const hasShear = Math.abs(layout.shear) > 1e-4;
    const hasScaleX = Math.abs(layout.scaleX - 1) > 1e-4;
    if (hasRotation || hasShear || hasScaleX) {
      transforms.push(`translate(${num(x)} ${num(y)})`);
      if (hasRotation) transforms.push(`rotate(${numPrecise(-layout.rotationDeg)})`);
      if (hasShear) transforms.push(`skewX(${numPrecise(-(Math.atan(layout.shear) * 180) / Math.PI)})`);
      if (hasScaleX) transforms.push(`scale(${numPrecise(layout.scaleX)} 1)`);
    }
    const coords = transforms.length > 0 ? 'x="0" y="0"' : `x="${num(x)}" y="${num(y)}"`;
    const transformAttr = transforms.length > 0 ? ` transform="${transforms.join(' ')}"` : '';
    const weight = layout.bold ? ' font-weight="bold"' : '';
    const italic = layout.italic ? ' font-style="italic"' : '';
    const size = layout.heightPt * TEXT_EM_SHARE * this.userScale;
    return `<text ${coords} font-family="${FONT_FAMILY}" font-size="${numPrecise(size)}" ${fillAttr}${weight}${italic}${transformAttr} xml:space="preserve">${escapeXml(layout.text)}</text>`;
  }

  private async imageElement(entity: NormalizedEntity): Promise<string | null> {
    if (entity.geometry.kind !== 'image') return null;
    const png = await imageToPng(entity.geometry.image);
    if (png === null) return null;
    const first = toPage(this.page, entity.geometry.image.min);
    const second = toPage(this.page, entity.geometry.image.max);
    const x = Math.min(first.x, second.x) * this.userScale;
    const y = Math.min(first.y, second.y) * this.userScale;
    const width = Math.abs(second.x - first.x) * this.userScale;
    const height = Math.abs(second.y - first.y) * this.userScale;
    const opacityAttr = entity.style.opacity < 1 ? ` opacity="${numPrecise(entity.style.opacity)}"` : '';
    return `<image x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${num(height)}"${opacityAttr} preserveAspectRatio="none" href="data:image/png;base64,${png.toString('base64')}"/>`;
  }

  async add(entity: NormalizedEntity): Promise<void> {
    if (!entity.style.visible) return;
    const geometry = entity.geometry;
    if (geometry.kind !== 'text' && geometry.kind !== 'image' && gouraudParts(geometry) === null) {
      const commands = geometryCommands(geometry);
      if (commands !== null && commands.length > 0) await this.addPath(commands, entity);
      return;
    }
    if (geometry.kind === 'text' && entity.glyphOutline !== null) {
      if (entity.glyphOutline.length > 0) {
        const outlineEntity: NormalizedEntity = {
          ...entity,
          geometry: { kind: 'path', fillRule: 'nonzero', figures: entity.glyphOutline },
        };
        await this.addPath(figureCommands(entity.glyphOutline), outlineEntity);
      }
      return;
    }
    this.flushRun();
    let element: string | null;
    if (geometry.kind === 'text') {
      element = await this.textElement(entity);
    } else if (geometry.kind === 'image') {
      element = await this.imageElement(entity);
    } else {
      element = (gouraudParts(geometry) as ColoredPart[]).map((part) => this.gouraudElement(part, entity)).join('');
    }
    if (element !== null) this.body.push(this.wrap(entity, element));
  }

  build(width: number, height: number, title: string): string {
    this.flushRun();
    const background = `<rect width="${num(width)}" height="${num(height)}" fill="${hex(this.page.background)}"/>`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${num(width)} ${num(height)}" width="${num(width)}" height="${num(height)}">
<title>${escapeXml(title)}</title>
<defs>${this.shared.defs.join('')}</defs>
${background}
${this.body.join('\n')}
</svg>`;
  }
}

/** The SVG of a sheet. A sheet whose long side is over `SVG_MAX_LONG_SIDE` points is declared smaller, so that a raster of it stays within the pixel limits. */
export async function sheetToSvg(sheet: NormalizedSheet, title: string): Promise<DwfSvg> {
  const page = sheetPage(sheet);
  const longest = Math.max(page.widthPt, page.heightPt, 1);
  const userScale = longest > SVG_MAX_LONG_SIDE ? SVG_MAX_LONG_SIDE / longest : 1;
  const width = Math.max(page.widthPt * userScale, 1);
  const height = Math.max(page.heightPt * userScale, 1);
  const builder = new SvgBuilder(page, userScale);
  for (const entity of sheet.entities) await builder.add(entity);
  return { svg: builder.build(width, height, title), width, height };
}
