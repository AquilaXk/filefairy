import { CLOSE, COORDINATES_OF, CURVE_TO, extentOf, LINE_TO, MOVE_TO, QUADRATIC_TO } from '../pdf-content-shapes';
import { isValidDropShadow, VALID_PATTERN_PRESETS } from '../pdf-text-pattern';
import type { PageShape } from './model';
import { effectExtentPadEmu, NS_WPG, NS_WPS, pageShapeContent, pointsToEmu, shapeProperties, wordShapeAnchor } from './shape-xml';
import { shapesToMetafile } from './word-shape-emf';

/**
 * Dense DrawingML shape batching and grouping for WordprocessingML (`docx.ts`).
 *
 * When a PDF page holds hundreds or thousands of painted vector primitives (scatter dots,
 * chart ticks, diagram rules, map polygons), emitting each primitive as its own `<wp:anchor>`
 * triggers quadratic `SdrObject`/`SwAnchoredObject` import and layout cost in LibreOffice Writer
 * (`writerfilter/source/dmapper/GraphicHelpers.cxx`, `sw/source/core/layout/`).
 *
 * For dense runs, this module preserves exact paint order, stroke vs fill semantics, and visual
 * appearance while collapsing shapes into far fewer DrawingML objects:
 *  1. Same-style opaque non-gradient shapes batch together across non-overlapping (or identical
 *     uniform opaque colour) intervening batches using a bounded lookback window (strictly O(N)).
 *  2. Filled batches pack AABB-disjoint shapes into layers (`<a:path>` inside `<a:pathLst>`,
 *     ECMA-376 §20.1.9.15) via a fixed spatial grid so overlapping filled shapes never XOR out
 *     under even-odd filling; stroke-only batches share one `<a:path fill="none">`.
 *  3. Multi-batch runs wrap inside one `<wpg:wgp>` WordprocessingGroup (`[MS-ODRAWXML]` §2.6.2.1)
 *     so an entire page's background shapes occupy a single `<wp:anchor>`.
 *
 * Packing cannot go below one drawing object for each distinct fill, stroke and width that the painter order lets meet, and the
 * office suite's cost grows with the square of the objects of a document whatever their geometry (entry 520 of
 * `docs/policy-decisions.md`). So where a writer is given a way to embed a picture (`embedMetafile`), a row of
 * `PICTURE_RUN_MIN_SHAPES` solid shapes of a page run is written as one Enhanced Metafile instead (`word-shape-emf.ts`): one object
 * that both readers draw as vectors in the order of the records.
 */

/**
 * Document-wide page-relative shape count above which every multi-shape page run batches into
 * compound `<a:pathLst>` shapes wrapped in `<wpg:wgp>`. LibreOffice Writer's `SdrPage` and
 * `GraphicZOrderHelper` scale quadratically with total document-wide anchored objects, so a
 * multi-page document with many moderate-size shape pages also needs every multi-shape page batched.
 *
 * A batch is one drawing to a reader that counts drawings, so below the budget every shape is its own anchor. The budget is measured:
 * the 189 govdocs1 PDFs of the real-world cache written without batching and printed by LibreOffice 24.2 on the Linux VM (60 s limit).
 * Every file up to 2,573 page-relative shapes prints in 7.2 s at most (the slowest, 2,473 shapes), and the next files, with 3,008 shapes and
 * more, take 9.3 s to over 60 s. 3,000 lies in that gap and keeps every file below it under 10 s; entry 518 of `docs/policy-decisions.md`
 * has the table. (One file of 238 shapes takes 14 s for its 104,000 table cells, which no budget of shapes changes.)
 */
export const PAGE_SHAPE_BATCH_THRESHOLD = 3_000;
/**
 * Shapes of a header or footer above which they batch (entry 483's count). They are set again on every page, so the layout cost of
 * a run is its size times the pages, and the document-wide budget above, which counts the body once, does not cover them.
 */
export const FURNITURE_SHAPE_BATCH_THRESHOLD = 32;
/**
 * Solid shapes in a row of one page run above which a document over the budget writes them as one metafile picture and not as
 * packed shapes. The office suite's cost grows with the square of the drawing objects (entry 520), and packed shapes cannot go
 * below one object for every distinct fill, stroke and width of a page that the painter order lets meet.
 */
export const PICTURE_RUN_MIN_SHAPES = 16;
/** Paragraph-relative shape count above which a non-`pageFlow` paragraph's shapes batch. */
export const FLOW_SHAPE_BATCH_THRESHOLD = 512;

/** Minimum overlap padding (points) for stroked shapes so zero-width/hairline collinear lines never commute past each other. */
const MIN_STROKE_PAD_PT = 0.25;
/** Signed EMU coordinate cap keeping all offsets and extents strictly inside OOXML 32-bit ST_Coordinate bounds. */
const MAX_COORD_EMU = 1_000_000_000;
const HEX_COLOR_RE = /^[0-9A-Fa-f]{6}$/;
/** Maximum earlier batches inspected when trying to merge a shape while preserving painter's order. */
const MAX_PAINTER_LOOKBACK = 64;
/** Above this batch size, overlap checks fall back to the batch's aggregate AABB so painter lookback stays O(1). */
const MAX_EXACT_OVERLAP_ITEMS = 64;
/** Maximum shapes combined into one `<wps:wsp>` batch. */
const MAX_SHAPES_PER_BATCH = 4_096;
/** Spatial grid resolution for O(1) disjoint-layer packing inside large filled batches. */
const LAYER_GRID_SIDE = 32;
const LAYER_GRID_THRESHOLD = 32;
const LAYER_MAX_CELLS_PER_SHAPE = 16;
/** Cap on greedy `<a:path>` layers scanned per batch; shapes past the cap emit their own `<a:path>` directly. */
const MAX_PACKED_LAYERS = 32;

interface PaddedBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface EmuExtents {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface StyleBatch {
  key: string | null;
  color: string | null;
  items: PageShape[];
  boxes: PaddedBox[];
  bounds: PaddedBox;
}

interface EmittedWsp {
  xml: string;
  minEmuX: number;
  minEmuY: number;
  cx: number;
  cy: number;
}

function isInEmuRange(points: number): boolean {
  const emu = pointsToEmu(points);
  return Number.isFinite(emu) && Math.abs(emu) <= MAX_COORD_EMU;
}

function isValidGradient(gradient: NonNullable<PageShape['gradient']>): boolean {
  if (gradient.stops.length === 0) return false;
  if (gradient.kind === 'linear') {
    if (!Number.isFinite(gradient.angleDeg)) return false;
  } else if (!Number.isFinite(gradient.fx) || !Number.isFinite(gradient.fy) || gradient.fx < 0 || gradient.fx > 1 || gradient.fy < 0 || gradient.fy > 1) {
    return false;
  }
  for (let i = 0; i < gradient.stops.length; i++) {
    const stop = gradient.stops[i];
    if (!Number.isFinite(stop.pos) || !HEX_COLOR_RE.test(stop.color)) return false;
    if (stop.alpha !== undefined && !Number.isFinite(stop.alpha)) return false;
  }
  return true;
}

function isValidPattern(pattern: NonNullable<PageShape['pattern']>): boolean {
  if (!VALID_PATTERN_PRESETS.has(pattern.preset) || !HEX_COLOR_RE.test(pattern.fgColor)) return false;
  if (pattern.bgColor !== undefined && !HEX_COLOR_RE.test(pattern.bgColor)) return false;
  if (pattern.fgAlpha !== undefined && (!Number.isFinite(pattern.fgAlpha) || pattern.fgAlpha < 0 || pattern.fgAlpha > 1)) return false;
  return true;
}

function isValidShapeStyle(shape: PageShape): boolean {
  if (shape.fill !== undefined && !HEX_COLOR_RE.test(shape.fill)) return false;
  if (shape.stroke !== undefined) {
    if (!HEX_COLOR_RE.test(shape.stroke)) return false;
    if (shape.strokeWidthPt !== undefined && (!Number.isFinite(shape.strokeWidthPt) || shape.strokeWidthPt < 0)) return false;
  }
  if (shape.alpha !== undefined && (!Number.isFinite(shape.alpha) || shape.alpha < 0 || shape.alpha > 1)) return false;
  if (shape.strokeAlpha !== undefined && (!Number.isFinite(shape.strokeAlpha) || shape.strokeAlpha < 0 || shape.strokeAlpha > 1)) return false;
  if (shape.gradient !== undefined && !isValidGradient(shape.gradient)) return false;
  if (shape.pattern !== undefined && !isValidPattern(shape.pattern)) return false;
  if (!isValidDropShadow(shape.shadow)) return false;
  return true;
}

function isValidShape(shape: PageShape): boolean {
  if (!Number.isFinite(shape.x) || !Number.isFinite(shape.y) || !Number.isFinite(shape.width) || !Number.isFinite(shape.height)) {
    return false;
  }
  if (shape.width < 0 || shape.height < 0 || !isValidShapeStyle(shape)) return false;
  if (shape.kind === 'path' && shape.path !== undefined) {
    const ext = extentOf(shape.path);
    if (!Number.isFinite(ext.x0) || !Number.isFinite(ext.y0) || !Number.isFinite(ext.x1) || !Number.isFinite(ext.y1)) return false;
    return isInEmuRange(shape.x + ext.x0) && isInEmuRange(shape.x + ext.x1) && isInEmuRange(shape.y + ext.y0) && isInEmuRange(shape.y + ext.y1);
  }
  return isInEmuRange(shape.x) && isInEmuRange(shape.x + shape.width) && isInEmuRange(shape.y) && isInEmuRange(shape.y + shape.height);
}

function shapePointBox(shape: PageShape): PaddedBox {
  if (shape.kind === 'path' && shape.path) {
    const ext = extentOf(shape.path);
    return { x0: shape.x + ext.x0, y0: shape.y + ext.y0, x1: shape.x + ext.x1, y1: shape.y + ext.y1 };
  }
  return { x0: shape.x, y0: shape.y, x1: shape.x + shape.width, y1: shape.y + shape.height };
}

function paddedBoxOf(shape: PageShape): PaddedBox {
  const base = shapePointBox(shape);
  const pad = shape.stroke !== undefined ? Math.max(MIN_STROKE_PAD_PT, Math.max(0, shape.strokeWidthPt ?? 0) / 2) : 0;
  return { x0: base.x0 - pad, y0: base.y0 - pad, x1: base.x1 + pad, y1: base.y1 + pad };
}

function boxesOverlap(a: PaddedBox, b: PaddedBox): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function expandBox(target: PaddedBox, add: PaddedBox): void {
  if (add.x0 < target.x0) target.x0 = add.x0;
  if (add.y0 < target.y0) target.y0 = add.y0;
  if (add.x1 > target.x1) target.x1 = add.x1;
  if (add.y1 > target.y1) target.y1 = add.y1;
}

function batchOverlapsBox(batch: StyleBatch, box: PaddedBox): boolean {
  if (!boxesOverlap(batch.bounds, box)) return false;
  if (batch.boxes.length > MAX_EXACT_OVERLAP_ITEMS) return true;
  for (let i = 0; i < batch.boxes.length; i++) {
    if (boxesOverlap(batch.boxes[i], box)) return true;
  }
  return false;
}

/** Uniform opaque colour of a shape when both fill and stroke (if present) paint the exact same solid colour, else null. */
function uniformOpaqueColor(shape: PageShape): string | null {
  if (shape.gradient !== undefined || shape.pattern !== undefined || shape.shadow !== undefined || shape.alpha !== undefined || shape.strokeAlpha !== undefined) {
    return null;
  }
  const fill = shape.fill?.toUpperCase();
  const stroke = shape.stroke?.toUpperCase();
  if (fill !== undefined && stroke === undefined) return fill;
  if (fill === undefined && stroke !== undefined) return stroke;
  if (fill !== undefined && stroke === fill) return fill;
  return null;
}

function styleKeyOf(shape: PageShape): string | null {
  if (shape.gradient !== undefined || shape.pattern !== undefined || shape.shadow !== undefined || shape.alpha !== undefined || shape.strokeAlpha !== undefined) {
    return null;
  }
  const fill = shape.fill?.toUpperCase() ?? '';
  const stroke = shape.stroke?.toUpperCase() ?? '';
  const strokeEmu = stroke === '' ? '' : String(Math.max(pointsToEmu(shape.strokeWidthPt ?? 0), 1));
  return `${fill}|${stroke}|${strokeEmu}|${shape.dashed ? '1' : '0'}`;
}

/**
 * Groups shapes into same-style batches while strictly preserving painter's order.
 * Two opaque shapes of the exact same uniform colour commute visually; otherwise a shape never crosses an overlapping earlier batch.
 */
function batchShapesByStyle(validShapes: readonly PageShape[]): PageShape[][] {
  const batches: StyleBatch[] = [];
  for (let idx = 0; idx < validShapes.length; idx++) {
    const shape = validShapes[idx];
    const key = styleKeyOf(shape);
    const color = uniformOpaqueColor(shape);
    const box = paddedBoxOf(shape);
    const hasFillAndStroke = shape.fill !== undefined && shape.stroke !== undefined && shape.fill.toUpperCase() !== shape.stroke.toUpperCase();
    let placed = false;

    if (key !== null) {
      const stop = Math.max(0, batches.length - MAX_PAINTER_LOOKBACK);
      for (let i = batches.length - 1; i >= stop; i--) {
        const batch = batches[i];
        if (batch.key === key && batch.items.length < MAX_SHAPES_PER_BATCH) {
          // Shapes carrying both a fill and a distinct-colour stroke only merge when disjoint so fill-over-stroke layering stays exact.
          if (hasFillAndStroke && batchOverlapsBox(batch, box)) break;
          batch.items.push(shape);
          batch.boxes.push(box);
          expandBox(batch.bounds, box);
          placed = true;
          break;
        }
        if (color !== null && batch.color === color) continue;
        if (batchOverlapsBox(batch, box)) break;
      }
    }

    if (!placed) {
      batches.push({ key, color, items: [shape], boxes: [box], bounds: { ...box } });
    }
  }
  return batches.map((batch) => batch.items);
}

/** Exact integer-EMU bounding box of a validated shape's rendered geometry. */
function shapeEmuExtents(shape: PageShape): EmuExtents {
  if (shape.kind !== 'path' || !shape.path) {
    const x0 = pointsToEmu(shape.x);
    const y0 = pointsToEmu(shape.y);
    return { x0, y0, x1: pointsToEmu(shape.x + shape.width), y1: pointsToEmu(shape.y + shape.height) };
  }
  const path = shape.path;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let at = 0;
  while (at < path.length) {
    const count = COORDINATES_OF[path[at++]];
    if (count === undefined || at + count > path.length) break;
    for (let i = 0; i < count; i += 2) {
      const px = pointsToEmu(shape.x + path[at + i]);
      const py = pointsToEmu(shape.y + path[at + i + 1]);
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    at += count;
  }
  return { x0: minX, y0: minY, x1: maxX, y1: maxY };
}

function shapeSubpathXml(shape: PageShape, baseX: number, baseY: number): string {
  if (shape.kind === 'rect' || !shape.path) {
    const x0 = pointsToEmu(shape.x) - baseX;
    const y0 = pointsToEmu(shape.y) - baseY;
    const x1 = pointsToEmu(shape.x + shape.width) - baseX;
    const y1 = pointsToEmu(shape.y + shape.height) - baseY;
    return (
      `<a:moveTo><a:pt x="${x0}" y="${y0}"/></a:moveTo>` +
      `<a:lnTo><a:pt x="${x1}" y="${y0}"/></a:lnTo>` +
      `<a:lnTo><a:pt x="${x1}" y="${y1}"/></a:lnTo>` +
      `<a:lnTo><a:pt x="${x0}" y="${y1}"/></a:lnTo><a:close/>`
    );
  }
  const path = shape.path;
  let out = '';
  let at = 0;
  const pt = (index: number): string => `<a:pt x="${pointsToEmu(shape.x + path[index]) - baseX}" y="${pointsToEmu(shape.y + path[index + 1]) - baseY}"/>`;
  while (at < path.length) {
    const code = path[at++];
    const count = COORDINATES_OF[code];
    if (count === undefined || at + count > path.length) break;
    if (code === MOVE_TO) out += `<a:moveTo>${pt(at)}</a:moveTo>`;
    else if (code === LINE_TO) out += `<a:lnTo>${pt(at)}</a:lnTo>`;
    else if (code === CURVE_TO) out += `<a:cubicBezTo>${pt(at)}${pt(at + 2)}${pt(at + 4)}</a:cubicBezTo>`;
    else if (code === QUADRATIC_TO) out += `<a:quadBezTo>${pt(at)}${pt(at + 2)}</a:quadBezTo>`;
    else if (code === CLOSE) out += '<a:close/>';
    at += count;
  }
  return out;
}

interface SpatialLayer {
  boxes: PaddedBox[];
  cmds: string[];
  large: PaddedBox[];
  cells: Map<number, PaddedBox[]> | null;
}

function cellRange(box: PaddedBox, originX: number, originY: number, invW: number, invH: number): [number, number, number, number] {
  const gx0 = Math.max(0, Math.min(LAYER_GRID_SIDE - 1, Math.floor((box.x0 - originX) * invW)));
  const gy0 = Math.max(0, Math.min(LAYER_GRID_SIDE - 1, Math.floor((box.y0 - originY) * invH)));
  const gx1 = Math.max(0, Math.min(LAYER_GRID_SIDE - 1, Math.floor((box.x1 - originX) * invW)));
  const gy1 = Math.max(0, Math.min(LAYER_GRID_SIDE - 1, Math.floor((box.y1 - originY) * invH)));
  return [gx0, gy0, gx1, gy1];
}

function layerOverlaps(layer: SpatialLayer, box: PaddedBox, range: [number, number, number, number] | null): boolean {
  if (!layer.cells || !range) {
    for (let i = 0; i < layer.boxes.length; i++) {
      if (boxesOverlap(layer.boxes[i], box)) return true;
    }
    return false;
  }
  for (let i = 0; i < layer.large.length; i++) {
    if (boxesOverlap(layer.large[i], box)) return true;
  }
  const [gx0, gy0, gx1, gy1] = range;
  for (let gy = gy0; gy <= gy1; gy++) {
    const row = gy * LAYER_GRID_SIDE;
    for (let gx = gx0; gx <= gx1; gx++) {
      const bucket = layer.cells.get(row + gx);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        if (boxesOverlap(bucket[i], box)) return true;
      }
    }
  }
  return false;
}

function addBoxToLayer(layer: SpatialLayer, box: PaddedBox, cmd: string, range: [number, number, number, number] | null): void {
  layer.boxes.push(box);
  layer.cmds.push(cmd);
  if (!layer.cells || !range) return;
  const [gx0, gy0, gx1, gy1] = range;
  if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > LAYER_MAX_CELLS_PER_SHAPE) {
    layer.large.push(box);
    return;
  }
  for (let gy = gy0; gy <= gy1; gy++) {
    const row = gy * LAYER_GRID_SIDE;
    for (let gx = gx0; gx <= gx1; gx++) {
      const key = row + gx;
      const bucket = layer.cells.get(key);
      if (bucket) bucket.push(box);
      else layer.cells.set(key, [box]);
    }
  }
}

/**
 * Packs a batch's shapes into `<a:path>` elements inside `<a:pathLst>`:
 *  - Stroke-only batches share one `<a:path fill="none">` (strokes never XOR).
 *  - Filled batches pack AABB-disjoint shapes into each `<a:path>` so overlapping fills paint
 *    in separate `<a:path>` elements and never punch even-odd XOR holes.
 */
function buildPathListXml(batch: readonly PageShape[], baseX: number, baseY: number, cx: number, cy: number): string {
  if (batch[0].fill === undefined) {
    const cmds = batch.map((shape) => shapeSubpathXml(shape, baseX, baseY)).join('');
    return `<a:path w="${cx}" h="${cy}" fill="none">${cmds}</a:path>`;
  }

  const boxes = batch.map(paddedBoxOf);
  let minX = boxes[0].x0;
  let minY = boxes[0].y0;
  let maxX = boxes[0].x1;
  let maxY = boxes[0].y1;
  for (let i = 1; i < boxes.length; i++) {
    if (boxes[i].x0 < minX) minX = boxes[i].x0;
    if (boxes[i].y0 < minY) minY = boxes[i].y0;
    if (boxes[i].x1 > maxX) maxX = boxes[i].x1;
    if (boxes[i].y1 > maxY) maxY = boxes[i].y1;
  }
  const rawInvW = maxX > minX ? LAYER_GRID_SIDE / (maxX - minX) : 0;
  const rawInvH = maxY > minY ? LAYER_GRID_SIDE / (maxY - minY) : 0;
  const useGrid = batch.length > LAYER_GRID_THRESHOLD && Number.isFinite(rawInvW) && Number.isFinite(rawInvH) && rawInvW > 0 && rawInvH > 0;
  const invW = useGrid ? rawInvW : 0;
  const invH = useGrid ? rawInvH : 0;

  const layers: SpatialLayer[] = [];
  const overflowPaths: string[] = [];

  for (let i = 0; i < batch.length; i++) {
    const box = boxes[i];
    const cmd = shapeSubpathXml(batch[i], baseX, baseY);
    const range = useGrid ? cellRange(box, minX, minY, invW, invH) : null;
    let placed = false;
    for (let li = 0; li < layers.length; li++) {
      if (!layerOverlaps(layers[li], box, range)) {
        addBoxToLayer(layers[li], box, cmd, range);
        placed = true;
        break;
      }
    }
    if (!placed) {
      if (layers.length < MAX_PACKED_LAYERS) {
        const layer: SpatialLayer = { boxes: [], cmds: [], large: [], cells: useGrid ? new Map() : null };
        addBoxToLayer(layer, box, cmd, range);
        layers.push(layer);
      } else {
        overflowPaths.push(`<a:path w="${cx}" h="${cy}">${cmd}</a:path>`);
      }
    }
  }

  return layers.map((layer) => `<a:path w="${cx}" h="${cy}">${layer.cmds.join('')}</a:path>`).join('') + overflowPaths.join('');
}

function singletonGeometryBox(shape: PageShape): { minEmuX: number; minEmuY: number; cx: number; cy: number } {
  if (shape.kind === 'path' && shape.path) {
    const box = extentOf(shape.path);
    return {
      minEmuX: pointsToEmu(shape.x + box.x0),
      minEmuY: pointsToEmu(shape.y + box.y0),
      cx: Math.max(pointsToEmu(box.x1 - box.x0), 1),
      cy: Math.max(pointsToEmu(box.y1 - box.y0), 1),
    };
  }
  return {
    minEmuX: pointsToEmu(shape.x),
    minEmuY: pointsToEmu(shape.y),
    cx: Math.max(pointsToEmu(shape.width), 1),
    cy: Math.max(pointsToEmu(shape.height), 1),
  };
}

function emitBatchWsp(batch: readonly PageShape[], groupOriginX: number, groupOriginY: number, inGroup: boolean, z: number): EmittedWsp {
  if (batch.length === 1) {
    const shape = batch[0];
    const box = singletonGeometryBox(shape);
    const scale = inGroup
      ? { x: (pt: number) => pointsToEmu(shape.x + pt) - groupOriginX, y: (pt: number) => pointsToEmu(shape.y + pt) - groupOriginY, length: pointsToEmu }
      : { x: () => 0, y: () => 0, length: pointsToEmu };
    const spPr = shapeProperties(pageShapeContent(shape, z), scale, 'wps:spPr');
    return { xml: `<wps:wsp><wps:cNvSpPr/>${spPr}<wps:bodyPr/></wps:wsp>`, ...box };
  }

  let minEmuX = Number.POSITIVE_INFINITY;
  let minEmuY = Number.POSITIVE_INFINITY;
  let maxEmuX = Number.NEGATIVE_INFINITY;
  let maxEmuY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < batch.length; i++) {
    const ext = shapeEmuExtents(batch[i]);
    if (ext.x0 < minEmuX) minEmuX = ext.x0;
    if (ext.y0 < minEmuY) minEmuY = ext.y0;
    if (ext.x1 > maxEmuX) maxEmuX = ext.x1;
    if (ext.y1 > maxEmuY) maxEmuY = ext.y1;
  }
  const cx = Math.max(maxEmuX - minEmuX, 1);
  const cy = Math.max(maxEmuY - minEmuY, 1);
  const offX = inGroup ? minEmuX - groupOriginX : 0;
  const offY = inGroup ? minEmuY - groupOriginY : 0;

  const first = batch[0];
  const pathList = buildPathListXml(batch, minEmuX, minEmuY, cx, cy);
  const fillXml = first.fill === undefined ? '<a:noFill/>' : `<a:solidFill><a:srgbClr val="${first.fill.toUpperCase()}"/></a:solidFill>`;
  const dashXml = first.dashed ? '<a:prstDash val="dash"/>' : '';
  const lineXml =
    first.stroke === undefined
      ? '<a:ln><a:noFill/></a:ln>'
      : `<a:ln w="${Math.max(pointsToEmu(first.strokeWidthPt ?? 0), 1)}"><a:solidFill><a:srgbClr val="${first.stroke.toUpperCase()}"/></a:solidFill>${dashXml}</a:ln>`;
  const xml =
    `<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="${offX}" y="${offY}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:pathLst>${pathList}</a:pathLst></a:custGeom>` +
    `${fillXml}${lineXml}</wps:spPr><wps:bodyPr/></wps:wsp>`;
  return { xml, minEmuX, minEmuY, cx, cy };
}

interface AnchorSpec {
  drawingId: number;
  name: string;
  xEmu: number;
  yEmu: number;
  cx: number;
  cy: number;
  pageRelative: boolean;
  graphicUri: string;
  graphicBody: string;
  effectPad?: number;
}

function wrapAnchor(spec: AnchorSpec): string {
  const pad = spec.effectPad ?? 0;
  return (
    `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${spec.drawingId}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1">` +
    '<wp:simplePos x="0" y="0"/>' +
    `<wp:positionH relativeFrom="page"><wp:posOffset>${spec.xEmu}</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="${spec.pageRelative ? 'page' : 'paragraph'}"><wp:posOffset>${spec.yEmu}</wp:posOffset></wp:positionV>` +
    `<wp:extent cx="${spec.cx}" cy="${spec.cy}"/><wp:effectExtent l="${pad}" t="${pad}" r="${pad}" b="${pad}"/><wp:wrapNone/>` +
    `<wp:docPr id="${spec.drawingId}" name="${spec.name}"/><wp:cNvGraphicFramePr/>` +
    `<a:graphic><a:graphicData uri="${spec.graphicUri}">${spec.graphicBody}</a:graphicData></a:graphic>` +
    '</wp:anchor></w:drawing></w:r>'
  );
}

function emitDenseRun(run: readonly PageShape[], pageRelative: boolean, nextDrawingId: () => number): string {
  const valid = run.filter(isValidShape);
  if (valid.length === 0) return '';
  let maxEffectPad = 0;
  for (let i = 0; i < valid.length; i++) {
    const pad = effectExtentPadEmu(valid[i].shadow);
    if (pad > maxEffectPad) maxEffectPad = pad;
  }
  const batches = batchShapesByStyle(valid);
  if (batches.length === 1) {
    const id = nextDrawingId();
    const emitted = emitBatchWsp(batches[0], 0, 0, false, id);
    return wrapAnchor({
      drawingId: id,
      name: `Shape ${id}`,
      xEmu: emitted.minEmuX,
      yEmu: emitted.minEmuY,
      cx: emitted.cx,
      cy: emitted.cy,
      pageRelative,
      graphicUri: NS_WPS,
      graphicBody: emitted.xml,
      effectPad: maxEffectPad,
    });
  }

  let minEmuX = Number.POSITIVE_INFINITY;
  let minEmuY = Number.POSITIVE_INFINITY;
  let maxEmuX = Number.NEGATIVE_INFINITY;
  let maxEmuY = Number.NEGATIVE_INFINITY;
  for (let b = 0; b < batches.length; b++) {
    const items = batches[b];
    if (items.length === 1) {
      const box = singletonGeometryBox(items[0]);
      if (box.minEmuX < minEmuX) minEmuX = box.minEmuX;
      if (box.minEmuY < minEmuY) minEmuY = box.minEmuY;
      if (box.minEmuX + box.cx > maxEmuX) maxEmuX = box.minEmuX + box.cx;
      if (box.minEmuY + box.cy > maxEmuY) maxEmuY = box.minEmuY + box.cy;
      continue;
    }
    for (let i = 0; i < items.length; i++) {
      const ext = shapeEmuExtents(items[i]);
      if (ext.x0 < minEmuX) minEmuX = ext.x0;
      if (ext.y0 < minEmuY) minEmuY = ext.y0;
      if (ext.x1 > maxEmuX) maxEmuX = ext.x1;
      if (ext.y1 > maxEmuY) maxEmuY = ext.y1;
    }
  }
  const cx = Math.max(maxEmuX - minEmuX, 1);
  const cy = Math.max(maxEmuY - minEmuY, 1);
  const groupId = nextDrawingId();
  const children = batches.map((batch, index) => emitBatchWsp(batch, minEmuX, minEmuY, true, groupId + index).xml).join('');
  const groupXml =
    `<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/>` +
    `<a:chOff x="0" y="0"/><a:chExt cx="${cx}" cy="${cy}"/></a:xfrm></wpg:grpSpPr>${children}</wpg:wgp>`;
  return wrapAnchor({
    drawingId: groupId,
    name: `ShapeGroup ${groupId}`,
    xEmu: minEmuX,
    yEmu: minEmuY,
    cx,
    cy,
    pageRelative,
    graphicUri: NS_WPG,
    graphicBody: groupXml,
    effectPad: maxEffectPad,
  });
}

const NS_PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

/** Solid and opaque: what a metafile can hold. */
function isMetafileShape(shape: PageShape): boolean {
  return styleKeyOf(shape) !== null && isValidShape(shape);
}

/** One metafile picture anchored at its place on the page, or null when the shapes cannot be written as one. */
function emitMetafilePicture(shapes: readonly PageShape[], nextDrawingId: () => number, embedMetafile: (data: Uint8Array) => string): string | null {
  const metafile = shapesToMetafile(shapes);
  if (metafile === null) return null;
  const id = nextDrawingId();
  const name = `Shapes ${id}`;
  const relationshipId = embedMetafile(metafile.data);
  const body =
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${relationshipId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${metafile.widthEmu}" cy="${metafile.heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>`;
  return wrapAnchor({
    drawingId: id,
    name,
    xEmu: pointsToEmu(metafile.xPt),
    yEmu: pointsToEmu(metafile.yPt),
    cx: metafile.widthEmu,
    cy: metafile.heightEmu,
    pageRelative: true,
    graphicUri: NS_PIC,
    graphicBody: body,
  });
}

/**
 * A page run in painter order: each row of solid shapes as one metafile picture, and everything else (a gradient, a pattern, a
 * shadow, an opacity, a row too short) as the packed shapes of `emitDenseRun`. The anchors take their ids in painter order, which is
 * the order the office suite and Word stack them in.
 */
function emitPictureRun(run: readonly PageShape[], nextDrawingId: () => number, embedMetafile: (data: Uint8Array) => string): string {
  let xml = '';
  let start = 0;
  while (start < run.length) {
    const solid = isMetafileShape(run[start]);
    let end = start + 1;
    while (end < run.length && isMetafileShape(run[end]) === solid) end++;
    const row = run.slice(start, end);
    const picture = solid && row.length >= PICTURE_RUN_MIN_SHAPES ? emitMetafilePicture(row, nextDrawingId, embedMetafile) : null;
    xml += picture ?? emitDenseRun(row, true, nextDrawingId);
    start = end;
  }
  return xml;
}

/**
 * Serializes all background shapes attached to one WordprocessingML paragraph.
 * When `batchPageShapes` is true (document exceeds `PAGE_SHAPE_BATCH_THRESHOLD` page-relative shapes),
 * every run of two or more page-relative shapes batches into painter-order-preserving `<a:custGeom><a:pathLst>`
 * shapes wrapped in a `<wpg:wgp>` group, and with `embedMetafile` its rows of solid shapes become metafile pictures;
 * sparse documents stay individual `<wp:anchor>` shapes for direct editing.
 */
export function wordParagraphShapesXml(
  shapes: readonly PageShape[],
  nextDrawingId: () => number,
  batchPageShapes = false,
  embedMetafile?: (data: Uint8Array) => string
): string {
  return wordShapesXml(shapes, nextDrawingId, batchPageShapes, embedMetafile);
}

/** A picture of a page that is written among its shapes: the place it was painted at, and its markup for the stacking height it is given. */
export interface StackedPicture {
  z: number;
  draw: (stackingHeight: number) => string;
}

/**
 * The shapes and pictures of a page in the order the page painted them. Every anchor takes the next id as its stacking height, so a
 * picture stands above the shapes with a lower `z` and below those with a higher one, which a picture with a height of its own could not.
 * Both lists are in paint order.
 */
export function wordPageDrawingsXml(
  shapes: readonly PageShape[],
  pictures: readonly StackedPicture[],
  nextDrawingId: () => number,
  batchPageShapes = false,
  embedMetafile?: (data: Uint8Array) => string
): string {
  let xml = '';
  let from = 0;
  for (const picture of pictures) {
    let to = from;
    while (to < shapes.length && (shapes[to].z ?? 0) < picture.z) to++;
    xml += wordShapesXml(shapes.slice(from, to), nextDrawingId, batchPageShapes, embedMetafile);
    xml += picture.draw(nextDrawingId());
    from = to;
  }
  return xml + wordShapesXml(shapes.slice(from), nextDrawingId, batchPageShapes, embedMetafile);
}

function wordShapesXml(shapes: readonly PageShape[], nextDrawingId: () => number, batchPageShapes: boolean, embedMetafile?: (data: Uint8Array) => string): string {
  if (shapes.length === 0) return '';
  let xml = '';
  let start = 0;
  while (start < shapes.length) {
    const pageRelative = shapes[start].pageRelative === true;
    let end = start + 1;
    while (end < shapes.length && (shapes[end].pageRelative === true) === pageRelative) end++;
    const run = start === 0 && end === shapes.length ? shapes : shapes.slice(start, end);
    const shouldBatch = pageRelative
      ? (batchPageShapes && run.length > 1) || run.length > PAGE_SHAPE_BATCH_THRESHOLD
      : run.length > FLOW_SHAPE_BATCH_THRESHOLD;
    if (shouldBatch) {
      xml += pageRelative && embedMetafile ? emitPictureRun(run, nextDrawingId, embedMetafile) : emitDenseRun(run, pageRelative, nextDrawingId);
    } else {
      for (let i = 0; i < run.length; i++) xml += wordShapeAnchor(run[i], nextDrawingId());
    }
    start = end;
  }
  return xml;
}
