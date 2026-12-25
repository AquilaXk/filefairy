import PDFDocument from 'pdfkit';
import { configurePdfKitFontFallback, renderSafePdfText } from './office';
import { reportConversionWarning } from './conversion-warnings';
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
  type SheetPage,
} from './cad-dwf-paths';
import { imageBytesToPng, imageToPng } from './cad-dwf-images';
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
 * The sheets of a DWF file as one vector PDF, a page for each sheet at the size of its paper: the paths, fills, text and pictures of the file with
 * its colours and pen widths (entry 524 of docs/policy-decisions.md).
 */

const MIN_PAGE_PT = 1;
/** PDF limits the page to this side in points (the 14,400 of the specification). */
const MAX_PAGE_PT = 14_400;
const MAX_PDF_STROKE_RUN = 256;
const MAX_PDF_PATTERN_TILES = 4096;
const MAX_GRADIENT_SPREAD_CYCLES = 32;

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

function invertAffine(matrix: Affine2D): Affine2D | null {
  const det = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return {
    a: matrix.d * inv,
    b: -matrix.b * inv,
    c: -matrix.c * inv,
    d: matrix.a * inv,
    e: (matrix.c * matrix.f - matrix.d * matrix.e) * inv,
    f: (matrix.b * matrix.e - matrix.a * matrix.f) * inv,
  };
}

function commandBoundsInSpace(commands: readonly PathCommand[], page: SheetPage, invSpace: Affine2D | null): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number): void => {
    const pt = toPage(page, { x, y });
    const mappedX = invSpace ? invSpace.a * pt.x + invSpace.c * pt.y + invSpace.e : pt.x;
    const mappedY = invSpace ? invSpace.b * pt.x + invSpace.d * pt.y + invSpace.f : pt.y;
    if (mappedX < minX) minX = mappedX;
    if (mappedY < minY) minY = mappedY;
    if (mappedX > maxX) maxX = mappedX;
    if (mappedY > maxY) maxY = mappedY;
  };
  for (const command of commands) {
    if (command.op === 'M' || command.op === 'L') include(command.x, command.y);
    else if (command.op === 'C') {
      include(command.x1, command.y1);
      include(command.x2, command.y2);
      include(command.x, command.y);
    }
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : [0, 0, page.widthPt, page.heightPt];
}

function addNormalizedStops(
  gradient: PDFKit.PDFLinearGradient | PDFKit.PDFRadialGradient,
  stops: readonly NormalizedGradientStop[],
  opacityScale: number,
  spread: 'pad' | 'reflect' | 'repeat',
  kMin: number,
  kMax: number
): void {
  const clean = padGradientStops(stops).map((stop) => ({
    offset: stop.offset,
    rgb: [stop.color[0], stop.color[1], stop.color[2]] as [number, number, number],
    alpha: clamp((stop.color[3] / 255) * opacityScale, 0, 1),
  }));
  const entries: Array<{ pos: number; rgb: [number, number, number]; alpha: number }> = [];
  const totalCycles = Math.max(1, kMax - kMin);
  if (spread === 'pad' || totalCycles === 1) {
    for (const stop of clean) entries.push({ pos: stop.offset, rgb: stop.rgb, alpha: stop.alpha });
  } else {
    for (let cycle = kMin; cycle < kMax; cycle += 1) {
      const reversed = spread === 'reflect' && (Math.abs(cycle) & 1) === 1;
      const ordered = reversed ? [...clean].reverse() : clean;
      for (const stop of ordered) {
        const local = reversed ? 1 - stop.offset : stop.offset;
        const pos = clamp((cycle - kMin + local) / totalCycles, 0, 1);
        entries.push({ pos, rgb: stop.rgb, alpha: stop.alpha });
      }
    }
  }
  if (entries.length === 1) entries.push({ pos: 1, rgb: entries[0].rgb, alpha: entries[0].alpha });
  let prev = 0;
  for (let index = 0; index < entries.length; index += 1) {
    let pos: number;
    if (index === 0) pos = 0;
    else if (index === entries.length - 1) pos = 1;
    else pos = Math.max(prev, entries[index].pos);
    prev = pos;
    const entry = entries[index];
    const hexColor = `#${entry.rgb.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')).join('')}`;
    gradient.stop(pos, hexColor, entry.alpha < 1 ? entry.alpha : undefined);
  }
}

function pathOn(doc: PDFKit.PDFDocument, commands: readonly PathCommand[], page: SheetPage): void {
  const map = (x: number, y: number): [number, number] => {
    const point = toPage(page, { x, y });
    return [point.x, point.y];
  };
  for (const command of commands) {
    switch (command.op) {
      case 'M':
        doc.moveTo(...map(command.x, command.y));
        break;
      case 'L':
        doc.lineTo(...map(command.x, command.y));
        break;
      case 'C':
        doc.bezierCurveTo(...map(command.x1, command.y1), ...map(command.x2, command.y2), ...map(command.x, command.y));
        break;
      case 'Z':
        doc.closePath();
        break;
    }
  }
}

function clipTo(doc: PDFKit.PDFDocument, clip: NormalizedClip, page: SheetPage): void {
  pathOn(doc, figureCommands(clip.figures), page);
  doc.clip(clip.fillRule === 'nonzero' ? 'nonzero' : 'evenodd');
}

interface PdfStrokeRun {
  key: string;
  stroke: NonNullable<ReturnType<typeof entityInk>['stroke']>;
  commandsCount: number;
}

function strokeRunKey(stroke: NonNullable<ReturnType<typeof entityInk>['stroke']>): string {
  return `${stroke.color.join(',')}|${stroke.alpha.toFixed(4)}|${stroke.width.toFixed(3)}|${stroke.cap}|${stroke.join}|${stroke.dash.join(',')}`;
}

function flushPdfStrokeRun(doc: PDFKit.PDFDocument, run: PdfStrokeRun | null): void {
  if (run === null) return;
  doc.strokeColor([...run.stroke.color]).strokeOpacity(run.stroke.alpha);
  doc.lineWidth(run.stroke.width).lineCap(run.stroke.cap).lineJoin(run.stroke.join);
  if (run.stroke.dash.length > 0) doc.dash(run.stroke.dash[0], { space: run.stroke.dash[1] ?? run.stroke.dash[0] });
  else doc.undash();
  doc.stroke();
}

function gradientMatrixAndBounds(
  commands: readonly PathCommand[],
  page: SheetPage,
  mappingMode: 'absolute' | 'relative',
  brushTransform: Affine2D
): { spaceMatrix: Affine2D; localBounds: [number, number, number, number] } | null {
  if (mappingMode === 'relative') {
    const [minX, minY, maxX, maxY] = commandBoundsInSpace(commands, page, null);
    const width = Math.max(maxX - minX, 1e-3);
    const height = Math.max(maxY - minY, 1e-3);
    return { spaceMatrix: { a: width, b: 0, c: 0, d: height, e: minX, f: minY }, localBounds: [0, 0, 1, 1] };
  }
  const spaceMatrix = pageBrushMatrix(brushTransform, page, 1);
  const inv = invertAffine(spaceMatrix);
  if (inv === null) return null;
  return { spaceMatrix, localBounds: commandBoundsInSpace(commands, page, inv) };
}

type TransformableGradient = PDFKit.PDFGradient & {
  setTransform?: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
};

function setGradientTransform(grad: PDFKit.PDFGradient, matrix: Affine2D): void {
  const transformable: TransformableGradient = grad;
  if (typeof transformable.setTransform !== 'function') {
    throw new Error('PDFKit gradient does not support setTransform');
  }
  transformable.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
}

function buildLinearGradientPdf(
  doc: PDFKit.PDFDocument,
  commands: readonly PathCommand[],
  brush: NormalizedLinearGradientBrush,
  page: SheetPage,
  entityOpacity: number
): PDFKit.PDFLinearGradient | null {
  const setup = gradientMatrixAndBounds(commands, page, brush.mappingMode, brush.transform);
  if (setup === null) return null;
  const { spaceMatrix, localBounds } = setup;
  const [minX, minY, maxX, maxY] = localBounds;
  const dx = brush.endPoint.x - brush.startPoint.x;
  const dy = brush.endPoint.y - brush.startPoint.y;
  const lenSq = dx * dx + dy * dy;
  let kMin = 0;
  let kMax = 1;
  if (brush.spreadMethod !== 'pad' && lenSq > 1e-9) {
    const corners = [
      [minX, minY],
      [maxX, minY],
      [minX, maxY],
      [maxX, maxY],
    ];
    let tMin = Infinity;
    let tMax = -Infinity;
    for (const [cx, cy] of corners) {
      const t = ((cx - brush.startPoint.x) * dx + (cy - brush.startPoint.y) * dy) / lenSq;
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
    }
    kMin = clamp(Math.floor(tMin), -MAX_GRADIENT_SPREAD_CYCLES, MAX_GRADIENT_SPREAD_CYCLES);
    kMax = clamp(Math.ceil(tMax), kMin + 1, kMin + MAX_GRADIENT_SPREAD_CYCLES * 2);
  }
  const grad = doc.linearGradient(
    brush.startPoint.x + kMin * dx,
    brush.startPoint.y + kMin * dy,
    brush.startPoint.x + kMax * dx,
    brush.startPoint.y + kMax * dy
  );
  setGradientTransform(grad, spaceMatrix);
  addNormalizedStops(grad, brush.stops, brush.opacity * entityOpacity, brush.spreadMethod, kMin, kMax);
  return grad;
}

function buildRadialGradientPdf(
  doc: PDFKit.PDFDocument,
  commands: readonly PathCommand[],
  brush: NormalizedRadialGradientBrush,
  page: SheetPage,
  entityOpacity: number
): PDFKit.PDFRadialGradient | null {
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
  const base = gradientMatrixAndBounds(commands, page, brush.mappingMode, brush.transform);
  if (base === null) return null;
  const fullMatrix = mulAffine(base.spaceMatrix, ellipse);
  const inv = invertAffine(fullMatrix);
  if (inv === null) return null;
  const [minX, minY, maxX, maxY] = commandBoundsInSpace(commands, page, inv);
  let kMax = 1;
  if (brush.spreadMethod !== 'pad') {
    const maxRadius = Math.max(
      Math.hypot(minX - fx, minY - fy),
      Math.hypot(maxX - fx, minY - fy),
      Math.hypot(minX - fx, maxY - fy),
      Math.hypot(maxX - fx, maxY - fy)
    );
    kMax = clamp(Math.ceil(maxRadius), 1, MAX_GRADIENT_SPREAD_CYCLES);
  }
  const grad = doc.radialGradient(fx, fy, 0, fx * (1 - kMax), fy * (1 - kMax), kMax);
  setGradientTransform(grad, fullMatrix);
  addNormalizedStops(grad, brush.stops, brush.opacity * entityOpacity, brush.spreadMethod, 0, kMax);
  return grad;
}

interface PdfTileGrid {
  ixMin: number;
  ixMax: number;
  iyMin: number;
  iyMax: number;
}

function pdfTileGridBounds(bounds: readonly [number, number, number, number], vpWidth: number, vpHeight: number, tileMode: string): PdfTileGrid {
  if (tileMode === 'none') return { ixMin: 0, ixMax: 0, iyMin: 0, iyMax: 0 };
  const [minX, minY, maxX, maxY] = bounds;
  let ixMin = Math.floor(minX / vpWidth);
  let ixMax = Math.max(ixMin, Math.floor((maxX - 1e-6) / vpWidth));
  let iyMin = Math.floor(minY / vpHeight);
  let iyMax = Math.max(iyMin, Math.floor((maxY - 1e-6) / vpHeight));
  const total = (ixMax - ixMin + 1) * (iyMax - iyMin + 1);
  if (total > MAX_PDF_PATTERN_TILES) {
    reportConversionWarning('An XPS pattern tile grid exceeded the PDF tile cap and was trimmed.');
    const halfSide = Math.floor(Math.sqrt(MAX_PDF_PATTERN_TILES) / 2);
    const cx = Math.floor((ixMin + ixMax) / 2);
    const cy = Math.floor((iyMin + iyMax) / 2);
    ixMin = Math.max(ixMin, cx - halfSide);
    ixMax = Math.min(ixMax, cx + halfSide);
    iyMin = Math.max(iyMin, cy - halfSide);
    iyMax = Math.min(iyMax, cy + halfSide);
  }
  return { ixMin, ixMax, iyMin, iyMax };
}

interface PdfTileBrushContext {
  commands: readonly PathCommand[];
  evenOdd: boolean;
  brush: Extract<NormalizedBrush, { kind: 'image' | 'visual' }>;
  page: SheetPage;
  entityOpacity: number;
  hasUnicodeFont: boolean;
}

interface ResolvedTileBrush {
  viewbox: [number, number, number, number];
  viewport: [number, number, number, number];
  imageSize: [number, number];
  png: Buffer | null;
}

async function resolveTileBrushPdf(brush: Extract<NormalizedBrush, { kind: 'image' | 'visual' }>): Promise<ResolvedTileBrush | null> {
  if (brush.kind === 'image') {
    const png = await imageBytesToPng(brush.brush.data);
    if (png === null) return null;
    const imgSize: [number, number] = brush.brush.physicalSizeDip ?? [1, 1];
    const viewbox = brush.brush.viewbox ?? [0, 0, imgSize[0], imgSize[1]];
    const viewport = brush.brush.sourceViewport ?? [0, 0, brush.brush.physicalSizeDip?.[0] ?? viewbox[2], brush.brush.physicalSizeDip?.[1] ?? viewbox[3]];
    return { viewbox, viewport, imageSize: brush.brush.physicalSizeDip ?? [viewbox[2], viewbox[3]], png };
  }
  return { viewbox: brush.brush.viewbox, viewport: brush.brush.viewport, imageSize: [1, 1], png: null };
}

async function drawTileCellPdf(
  doc: PDFKit.PDFDocument,
  brush: Extract<NormalizedBrush, { kind: 'image' | 'visual' }>,
  resolved: ResolvedTileBrush,
  cell: { ix: number; iy: number; flipX: boolean; flipY: boolean; alpha: number; hasUnicodeFont: boolean }
): Promise<void> {
  const [vbx, vby, vbw, vbh] = resolved.viewbox;
  const [, , vpw, vph] = resolved.viewport;
  const sx = vpw / vbw;
  const sy = vph / vbh;
  doc.save();
  doc.translate(cell.ix * vpw + (cell.flipX ? vpw : 0), cell.iy * vph + (cell.flipY ? vph : 0));
  if (cell.flipX || cell.flipY) doc.scale(cell.flipX ? -1 : 1, cell.flipY ? -1 : 1);
  doc.rect(0, 0, vpw, vph).clip();
  if (resolved.png !== null) {
    doc.image(resolved.png, -vbx * sx, -vby * sy, { width: resolved.imageSize[0] * sx, height: resolved.imageSize[1] * sy });
  } else if (brush.kind === 'visual') {
    doc.translate(-vbx * sx, -vby * sy).scale(sx, sy);
    for (const childEntity of brush.brush.entities) {
      const scaledChild = cell.alpha < 1 ? { ...childEntity, style: { ...childEntity.style, opacity: childEntity.style.opacity * cell.alpha } } : childEntity;
      await drawEntity(doc, scaledChild, VISUAL_SHEET_PAGE, cell.hasUnicodeFont);
    }
  }
  doc.restore();
}

async function fillTileBrushPdf(doc: PDFKit.PDFDocument, context: PdfTileBrushContext): Promise<void> {
  const { commands, evenOdd, brush, page, entityOpacity, hasUnicodeFont } = context;
  const resolved = await resolveTileBrushPdf(brush);
  if (resolved === null) return;
  const [, , vbw, vbh] = resolved.viewbox;
  const [vpx, vpy, vpw, vph] = resolved.viewport;
  if (!(vbw > 0 && vbh > 0 && vpw > 0 && vph > 0)) return;
  const tileMatrix = mulAffine(pageBrushMatrix(brush.brush.transform, page, 1), translateAffine(vpx, vpy));
  const inv = invertAffine(tileMatrix);
  if (inv === null) return;
  const tileMode = (brush.brush.tileMode ?? 'None').toLowerCase();
  const grid = pdfTileGridBounds(commandBoundsInSpace(commands, page, inv), vpw, vph, tileMode);
  const alpha = brush.brush.opacity * entityOpacity;
  const flipXAllowed = tileMode === 'flipx' || tileMode === 'flipxy';
  const flipYAllowed = tileMode === 'flipy' || tileMode === 'flipxy';
  doc.save();
  pathOn(doc, commands, page);
  doc.clip(evenOdd ? 'evenodd' : 'nonzero');
  doc.transform(tileMatrix.a, tileMatrix.b, tileMatrix.c, tileMatrix.d, tileMatrix.e, tileMatrix.f);
  if (alpha < 1 && brush.kind === 'image') doc.opacity(alpha);
  for (let iy = grid.iyMin; iy <= grid.iyMax; iy += 1) {
    const flipY = flipYAllowed && (Math.abs(iy) & 1) === 1;
    for (let ix = grid.ixMin; ix <= grid.ixMax; ix += 1) {
      const flipX = flipXAllowed && (Math.abs(ix) & 1) === 1;
      await drawTileCellPdf(doc, brush, resolved, { ix, iy, flipX, flipY, alpha, hasUnicodeFont });
    }
  }
  doc.restore();
}

function buildBrushGradientPdf(
  doc: PDFKit.PDFDocument,
  commands: readonly PathCommand[],
  brush: Extract<NormalizedBrush, { kind: 'linear_gradient' | 'radial_gradient' }>,
  page: SheetPage,
  entityOpacity: number
): PDFKit.PDFLinearGradient | PDFKit.PDFRadialGradient | null {
  return brush.kind === 'linear_gradient'
    ? buildLinearGradientPdf(doc, commands, brush.brush, page, entityOpacity)
    : buildRadialGradientPdf(doc, commands, brush.brush, page, entityOpacity);
}

async function drawPath(
  doc: PDFKit.PDFDocument,
  commands: readonly PathCommand[],
  entity: NormalizedEntity,
  page: SheetPage,
  hasUnicodeFont: boolean
): Promise<void> {
  const ink = entityInk(entity, page);
  if (ink.fill === null && ink.stroke === null) return;
  if (!hasNonSolidBrush(ink.fillBrush) && !hasNonSolidBrush(ink.strokeBrush)) {
    pathOn(doc, commands, page);
    if (ink.fill !== null && ink.stroke !== null) {
      doc.fillColor([...ink.fill.color]).fillOpacity(ink.fill.alpha).strokeColor([...ink.stroke.color]).strokeOpacity(ink.stroke.alpha);
      applyStroke(doc, ink.stroke, entity);
      doc.fillAndStroke(ink.fill.evenOdd ? 'evenodd' : 'nonzero');
    } else if (ink.fill !== null) {
      doc.fillColor([...ink.fill.color]).fillOpacity(ink.fill.alpha).fill(ink.fill.evenOdd ? 'evenodd' : 'nonzero');
    } else if (ink.stroke !== null) {
      doc.strokeColor([...ink.stroke.color]).strokeOpacity(ink.stroke.alpha);
      applyStroke(doc, ink.stroke, entity);
      doc.stroke();
    }
    return;
  }

  if (hasNonSolidBrush(ink.fillBrush)) {
    const evenOdd = ink.fill?.evenOdd ?? false;
    if (ink.fillBrush.kind === 'linear_gradient' || ink.fillBrush.kind === 'radial_gradient') {
      const grad = buildBrushGradientPdf(doc, commands, ink.fillBrush, page, entity.style.opacity);
      if (grad !== null) {
        doc.save();
        doc.fillOpacity(1);
        pathOn(doc, commands, page);
        doc.fill(grad, evenOdd ? 'evenodd' : 'nonzero');
        doc.restore();
      }
    } else {
      await fillTileBrushPdf(doc, { commands, evenOdd, brush: ink.fillBrush, page, entityOpacity: entity.style.opacity, hasUnicodeFont });
    }
  } else if (ink.fill !== null) {
    pathOn(doc, commands, page);
    doc.fillColor([...ink.fill.color]).fillOpacity(ink.fill.alpha).fill(ink.fill.evenOdd ? 'evenodd' : 'nonzero');
  }

  if (ink.stroke !== null) {
    if (ink.strokeBrush !== null && (ink.strokeBrush.kind === 'linear_gradient' || ink.strokeBrush.kind === 'radial_gradient')) {
      const grad = buildBrushGradientPdf(doc, commands, ink.strokeBrush, page, entity.style.opacity);
      if (grad !== null) {
        doc.save();
        doc.strokeOpacity(1);
        pathOn(doc, commands, page);
        applyStroke(doc, ink.stroke, entity);
        doc.stroke(grad);
        doc.restore();
        return;
      }
    }
    pathOn(doc, commands, page);
    doc.strokeColor([...ink.stroke.color]).strokeOpacity(ink.stroke.alpha);
    applyStroke(doc, ink.stroke, entity);
    doc.stroke();
  }
}

function drawGouraudPart(doc: PDFKit.PDFDocument, part: ColoredPart, entity: NormalizedEntity, page: SheetPage): void {
  pathOn(doc, part.commands, page);
  const opacity = part.alpha * entity.style.opacity;
  if (part.filled) {
    doc.fillColor([...part.color]).fillOpacity(opacity).strokeColor([...part.color]).strokeOpacity(opacity).lineWidth(0.3).fillAndStroke('nonzero');
  } else {
    doc.strokeColor([...part.color]).strokeOpacity(opacity).lineWidth(Math.max(entityInk(entity, page).stroke?.width ?? 0, HAIRLINE_PT)).undash().stroke();
  }
}

function applyStroke(doc: PDFKit.PDFDocument, stroke: NonNullable<ReturnType<typeof entityInk>['stroke']>, entity: NormalizedEntity): void {
  const width = entity.geometry.kind === 'polymarker' ? Math.max(stroke.width, MARKER_HALF_SIZE_PT) : stroke.width;
  doc.lineWidth(width).lineCap(stroke.cap).lineJoin(stroke.join);
  if (stroke.dash.length > 0) doc.dash(stroke.dash[0], { space: stroke.dash[1] ?? stroke.dash[0] });
  else doc.undash();
}

function drawText(doc: PDFKit.PDFDocument, entity: NormalizedEntity, page: SheetPage, hasUnicodeFont: boolean): void {
  const layout = fitWhipText(entity, page, (text, heightPt, bold, italic) => {
    try {
      return doc.fontSize(heightPt).widthOfString(text);
    } catch {
      return measureHelveticaWidthPt(text, heightPt, bold, italic);
    }
  });
  if (layout === null) return;
  const at = toPage(page, layout.position);
  const ink = entityInk(entity, page);
  const color = (ink.fill ?? ink.stroke)?.color ?? [0, 0, 0];
  doc.save();
  doc.fillColor([...color]).fillOpacity((ink.fill ?? ink.stroke)?.alpha ?? 1).fontSize(layout.heightPt);
  doc.translate(at.x, at.y);
  if (Math.abs(layout.rotationDeg) > 1e-4) doc.rotate(-layout.rotationDeg);
  if (Math.abs(layout.scaleX - 1) > 1e-4 || Math.abs(layout.shear) > 1e-4) {
    doc.transform(layout.scaleX, 0, -layout.shear, 1, 0, 0);
  }
  try {
    renderSafePdfText(doc, layout.text, hasUnicodeFont, { lineBreak: false, baseline: 'alphabetic' }, 0, 0);
  } catch {
    reportConversionWarning('Text of the sheet that no installed font can draw is left out of the PDF.');
  }
  doc.restore();
}

async function drawImage(doc: PDFKit.PDFDocument, entity: NormalizedEntity, page: SheetPage): Promise<void> {
  if (entity.geometry.kind !== 'image') return;
  const png = await imageToPng(entity.geometry.image);
  if (png === null) return;
  const first = toPage(page, entity.geometry.image.min);
  const second = toPage(page, entity.geometry.image.max);
  const opts = { width: Math.abs(second.x - first.x), height: Math.abs(second.y - first.y) };
  if (entity.style.opacity < 1) {
    doc.save();
    doc.opacity(entity.style.opacity);
    doc.image(png, Math.min(first.x, second.x), Math.min(first.y, second.y), opts);
    doc.restore();
  } else {
    doc.image(png, Math.min(first.x, second.x), Math.min(first.y, second.y), opts);
  }
}

async function drawEntity(doc: PDFKit.PDFDocument, entity: NormalizedEntity, page: SheetPage, hasUnicodeFont: boolean): Promise<void> {
  if (!entity.style.visible) return;
  const clips = [...entity.clips, ...entity.localClips];
  if (clips.length > 0) {
    doc.save();
    for (const clip of clips) clipTo(doc, clip, page);
  }
  const geometry = entity.geometry;
  if (geometry.kind === 'text') {
    if (entity.glyphOutline !== null) {
      await drawPath(doc, figureCommands(entity.glyphOutline), { ...entity, geometry: { kind: 'path', fillRule: 'nonzero', figures: entity.glyphOutline } }, page, hasUnicodeFont);
    } else {
      drawText(doc, entity, page, hasUnicodeFont);
    }
  } else if (geometry.kind === 'image') {
    await drawImage(doc, entity, page);
  } else if (gouraudParts(geometry) !== null) {
    for (const part of gouraudParts(geometry) as ColoredPart[]) drawGouraudPart(doc, part, entity, page);
  } else {
    const commands = geometryCommands(geometry);
    if (commands !== null && commands.length > 0) await drawPath(doc, commands, entity, page, hasUnicodeFont);
  }
  if (clips.length > 0) doc.restore();
}

function pageSizeOf(page: SheetPage): [number, number] {
  const clampDim = (value: number): number => Math.min(MAX_PAGE_PT, Math.max(MIN_PAGE_PT, value));
  return [clampDim(page.widthPt), clampDim(page.heightPt)];
}

function tryBatchStroke(doc: PDFKit.PDFDocument, entity: NormalizedEntity, page: SheetPage, run: PdfStrokeRun | null): { handled: boolean; run: PdfStrokeRun | null } {
  const geometry = entity.geometry;
  if (entity.clips.length > 0 || entity.localClips.length > 0 || geometry.kind === 'text' || geometry.kind === 'image' || geometry.kind === 'polymarker' || gouraudParts(geometry) !== null) {
    flushPdfStrokeRun(doc, run);
    return { handled: false, run: null };
  }
  const ink = entityInk(entity, page);
  if (ink.fill !== null || ink.stroke === null || hasNonSolidBrush(ink.fillBrush) || hasNonSolidBrush(ink.strokeBrush)) {
    flushPdfStrokeRun(doc, run);
    return { handled: false, run: null };
  }
  const commands = geometryCommands(geometry);
  if (commands === null || commands.length === 0) return { handled: true, run };
  const key = strokeRunKey(ink.stroke);
  let active = run;
  if (active !== null && (active.key !== key || active.commandsCount >= MAX_PDF_STROKE_RUN)) {
    flushPdfStrokeRun(doc, active);
    active = null;
  }
  pathOn(doc, commands, page);
  if (active === null) {
    active = { key, stroke: ink.stroke, commandsCount: 1 };
  } else {
    active.commandsCount += 1;
  }
  return { handled: true, run: active };
}

/** The PDF of the sheets, in the order given; accepts any iterable or async iterable so multi-sheet packages can stream page by page. */
export async function sheetsToPdf(sheets: Iterable<NormalizedSheet> | AsyncIterable<NormalizedSheet>): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0 });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const fallback = configurePdfKitFontFallback(doc);
  let hasPages = false;
  for await (const sheet of sheets) {
    hasPages = true;
    const page = sheetPage(sheet);
    const [width, height] = pageSizeOf(page);
    doc.addPage({ size: [width, height], margin: 0 });
    const shrink = Math.min(1, width / Math.max(page.widthPt, 1), height / Math.max(page.heightPt, 1));
    doc.save();
    doc.rect(0, 0, width, height).fill([...page.background]);
    if (shrink < 1) doc.scale(shrink);
    let run: PdfStrokeRun | null = null;
    for (const entity of sheet.entities) {
      if (!entity.style.visible) continue;
      const batched = tryBatchStroke(doc, entity, page, run);
      run = batched.run;
      if (batched.handled) continue;
      await drawEntity(doc, entity, page, fallback.hasUnicodeFont);
    }
    flushPdfStrokeRun(doc, run);
    doc.restore();
  }
  if (!hasPages) doc.addPage({ size: [MIN_PAGE_PT, MIN_PAGE_PT], margin: 0 });
  doc.end();
  return finished;
}
