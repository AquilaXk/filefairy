import type { Block, HeadingBlock, PageDropShadow, PageGradient, PageShape, ParagraphBlock } from '../document-model/model';
import { extentOf } from '../document-model/shape-xml';
import { COORDINATES_OF, isLightColour } from '../pdf-content-shapes';
import type { PdfContentRule, PdfContentShape, PdfDropShadow, PdfGradient, PdfPageContent } from '../pdf-text-types';
import { hexOf, type PageInk, ruleInside } from './ink';
import type { Box, Paragraph } from './types';

/**
 * The shapes a page paints that no paragraph or cell carries as its fill (outlines, bars, rules, figures) hung on the document's
 * paragraphs. A Word document flows the text of the pages, so a shape cannot keep a page position of its own; it keeps its place
 * against text. Shapes that lie over the text of a paragraph hang on it and are drawn behind that text. A group of shapes clear of all
 * text (a chart, a diagram) is a paragraph of its own, in the flow where the group stood, holding open as much height as the group has.
 */

/** Shapes whose vertical extents are this close (points) are one group. */
const GROUP_GAP = 6;
/** A group taller than this share of its page does not hold open its height: it is a frame or a backdrop, not a figure. */
const FIGURE_MAX_SHARE = 0.5;
/** A paragraph is under a group when they share this share of the paragraph's height. */
const OVER_TEXT_SHARE = 0.3;
/** Rules at most this thick (points) are lines; thicker ones are bars. */
const LINE_MAX_THICKNESS = 3;

/** Where a block of the model stood on its page. */
export interface BlockOrigin {
  pageNumber: number;
  box: Box;
}

/** The blocks of the model with, in step, the columns of each block's flow, where it stood (null when it came from no one place) and its page. */
export interface BodyBlocks {
  model: Block[];
  columnsOf: number[];
  origins: (BlockOrigin | null)[];
  pageOf: number[];
}

/** A rule as a shape: a stroked line, or a filled bar when it is thicker than a line. */
function ruleShape(rule: PdfContentRule): PdfContentShape {
  const z = rule.z ?? -1;
  const color = rule.color ?? 0;
  if (rule.thickness <= LINE_MAX_THICKNESS) {
    return {
      kind: 'path',
      x0: rule.x0,
      y0: rule.y0,
      x1: rule.x1,
      y1: rule.y1,
      stroke: color,
      strokeWidth: rule.thickness,
      ...(rule.strokeAlpha === undefined ? {} : { strokeAlpha: rule.strokeAlpha }),
      ...(rule.dashed ? { dashed: true } : {}),
      path: [0, rule.x0, rule.y0, 1, rule.x1, rule.y1],
      z,
    };
  }
  const half = rule.thickness / 2;
  const horizontal = rule.x1 - rule.x0 >= rule.y1 - rule.y0;
  return {
    kind: 'rect',
    x0: horizontal ? rule.x0 : rule.x0 - half,
    x1: horizontal ? rule.x1 : rule.x1 + half,
    y0: horizontal ? rule.y0 - half : rule.y0,
    y1: horizontal ? rule.y1 + half : rule.y1,
    fill: color,
    ...(rule.strokeAlpha === undefined ? {} : { alpha: rule.strokeAlpha }),
    z,
  };
}

/** The shapes of a page to hang on the document: the ones no text carries and the rules outside the tables, in paint order. */
function decorationsOf(
  page: PdfPageContent,
  ink: PageInk,
  tables: readonly Box[],
  excluded?: ReadonlySet<PdfContentShape | PdfContentRule>
): PdfContentShape[] {
  const rules = page.rules.filter((rule) => rule.inShape !== true && !excluded?.has(rule) && !tables.some((table) => ruleInside(rule, table)));
  const shapes = excluded ? ink.uncarried(page).filter((shape) => !excluded.has(shape)) : ink.uncarried(page);
  return [...shapes, ...rules.map(ruleShape)].sort((a, b) => a.z - b.z);
}

/** The hull of a shape: its box, or the box of all the coordinates of its path (control points included). */
function hullOf(shape: PdfContentShape): Box {
  return shape.path ? extentOf(shape.path) : { x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1 };
}

function pageGradientOf(gradient: PdfGradient): PageGradient {
  const stops = gradient.stops.map((stop) => ({
    pos: stop.pos,
    color: hexOf(stop.color),
    ...(stop.alpha === undefined ? {} : { alpha: stop.alpha }),
  }));
  if (gradient.kind === 'radial') return { kind: 'radial', fx: gradient.fx, fy: gradient.fy, stops };
  return { kind: 'linear', angleDeg: gradient.angleDeg, stops };
}

export function pageShadowOf(shadow: PdfDropShadow): PageDropShadow {
  return {
    color: hexOf(shadow.color),
    alpha: shadow.alpha,
    distPt: shadow.distPt,
    dirDeg: shadow.dirDeg,
    blurPt: shadow.blurPt,
  };
}

/** The shape as a `PageShape` whose top is `top` points under the top of the paragraph it hangs on, or at its own place on the page when `top` is null. */
function pageShapeOf(shape: PdfContentShape, hull: Box, top: number | null): PageShape {
  return {
    kind: shape.path ? 'path' : 'rect',
    x: hull.x0,
    y: hull.y0 - (top ?? 0),
    ...(top === null ? { pageRelative: true as const } : {}),
    width: hull.x1 - hull.x0,
    height: hull.y1 - hull.y0,
    ...(shape.fill === undefined ? {} : { fill: hexOf(shape.fill) }),
    ...(shape.gradient === undefined ? {} : { gradient: pageGradientOf(shape.gradient) }),
    ...(shape.pattern === undefined
      ? {}
      : {
          pattern: {
            preset: shape.pattern.preset,
            fgColor: hexOf(shape.pattern.fgColor),
            ...(shape.pattern.bgColor === undefined ? {} : { bgColor: hexOf(shape.pattern.bgColor) }),
            ...(shape.pattern.fgAlpha === undefined ? {} : { fgAlpha: shape.pattern.fgAlpha }),
          },
        }),
    ...(shape.shadow === undefined ? {} : { shadow: pageShadowOf(shape.shadow) }),
    ...(shape.stroke === undefined ? {} : { stroke: hexOf(shape.stroke), strokeWidthPt: shape.strokeWidth ?? 0 }),
    ...(shape.alpha === undefined ? {} : { alpha: shape.alpha }),
    ...(shape.strokeAlpha === undefined ? {} : { strokeAlpha: shape.strokeAlpha }),
    ...(shape.dashed ? { dashed: true } : {}),
    ...(shape.path ? { path: relativePath(shape.path, hull) } : {}),
    z: shape.z,
  };
}

/** Clamps a full-page background shape to `[0, page.width] x [0, page.height]` for WordprocessingML page placement. */
export function pageBackgroundShape(shape: PdfContentShape, page: PdfPageContent): PageShape {
  const x0 = Math.max(0, Math.min(page.width, shape.x0));
  const y0 = Math.max(0, Math.min(page.height, shape.y0));
  const x1 = Math.max(x0, Math.min(page.width, shape.x1));
  const y1 = Math.max(y0, Math.min(page.height, shape.y1));
  return pageShapeOf(shape, { x0, y0, x1, y1 }, null);
}

const FURNITURE_BAND_SHARE = 0.08;
const FURNITURE_BAND_MAX_SHARE = 0.14;
const FURNITURE_TEXT_SLACK_PT = 10;
const FURNITURE_KEY_QUANT_PT = 2;
const FURNITURE_MAX_SHAPES = 64;

interface FurnitureDecoration {
  source: PdfContentShape | PdfContentRule;
  shape: PdfContentShape;
  hull: Box;
  key: string;
}

function shapeStyleTag(shape: PdfContentShape): string {
  if (shape.gradient) return `g:${shape.gradient.kind}`;
  if (shape.pattern) return `p:${shape.pattern.preset}:${shape.pattern.fgColor}`;
  return `f:${shape.fill ?? -1}`;
}

function decorationFingerprint(shape: PdfContentShape, hull: Box): string {
  const q = (v: number): number => Math.round(v / FURNITURE_KEY_QUANT_PT);
  return `${shape.kind}|${q(hull.x0)},${q(hull.y0)},${q(hull.x1)},${q(hull.y1)}|${shapeStyleTag(shape)}|s:${shape.stroke ?? -1}`;
}

function bandDecorationsOf(
  page: PdfPageContent,
  ink: PageInk,
  tables: readonly Box[],
  band: 'header' | 'footer',
  bandLimitY: number
): FurnitureDecoration[] {
  const insideBand = (hull: Box): boolean =>
    band === 'header' ? hull.y1 <= bandLimitY && hull.y1 - hull.y0 <= bandLimitY : hull.y0 >= bandLimitY && hull.y1 - hull.y0 <= page.height - bandLimitY;
  const out: FurnitureDecoration[] = [];
  for (const shape of ink.uncarried(page)) {
    const hull = hullOf(shape);
    if (insideBand(hull)) out.push({ source: shape, shape, hull, key: decorationFingerprint(shape, hull) });
  }
  for (const rule of page.rules) {
    if (rule.inShape === true || tables.some((table) => ruleInside(rule, table))) continue;
    const shape = ruleShape(rule);
    const hull = hullOf(shape);
    if (insideBand(hull)) out.push({ source: rule, shape, hull, key: decorationFingerprint(shape, hull) });
  }
  return out.sort((a, b) => a.shape.z - b.shape.z);
}

function bandCoveredByDarkFill(shapes: readonly PdfContentShape[], paragraphs: readonly Paragraph[]): boolean {
  if (paragraphs.length === 0) return false;
  return paragraphs.every((p) =>
    shapes.some(
      (s) =>
        s.kind === 'rect' &&
        s.fill !== undefined &&
        !isLightColour(s.fill) &&
        (s.alpha ?? 1) >= 0.9 &&
        s.x0 <= p.box.x0 + 3 &&
        s.x1 >= p.box.x1 - 3 &&
        s.y0 <= p.box.y0 + 3 &&
        s.y1 >= p.box.y1 - 3
    )
  );
}

export interface FurnitureShapesResult {
  headerShapes: PageShape[];
  footerShapes: PageShape[];
  /** Source shapes and rules carried into `header1.xml` / `footer1.xml`, keyed by page number, so `hangShapes` does not duplicate them. */
  carried: Map<number, Set<PdfContentShape | PdfContentRule>>;
  headerFilled: boolean;
  footerFilled: boolean;
}

interface BandCollectionContext {
  band: 'header' | 'footer';
  pages: readonly PdfPageContent[];
  ink: PageInk;
  grids: ReadonlyMap<number, readonly Box[]>;
  bandPages: ReadonlySet<number>;
  bandParagraphs: readonly Paragraph[];
  carried: Map<number, Set<PdfContentShape | PdfContentRule>>;
}

function bandLimitYForPage(band: 'header' | 'footer', pageHeight: number, singlePage: boolean, textEdge: number): number {
  const defaultEdge = band === 'header' ? pageHeight * FURNITURE_BAND_SHARE : pageHeight * (1 - FURNITURE_BAND_SHARE);
  if (singlePage) return defaultEdge;
  if (band === 'header') {
    return Math.min(pageHeight * FURNITURE_BAND_MAX_SHARE, Math.max(defaultEdge, textEdge + FURNITURE_TEXT_SLACK_PT));
  }
  return Math.max(pageHeight * (1 - FURNITURE_BAND_MAX_SHARE), Math.min(defaultEdge, textEdge - FURNITURE_TEXT_SLACK_PT));
}

function collectBandShapes(ctx: BandCollectionContext): { shapes: PageShape[]; filled: boolean } {
  const { band, pages, ink, grids, bandPages, bandParagraphs, carried } = ctx;
  if (bandParagraphs.length === 0 || bandPages.size === 0) return { shapes: [], filled: false };
  const byPage = new Map<number, FurnitureDecoration[]>();
  const keyPages = new Map<string, Set<number>>();
  const textEdge =
    band === 'header' ? Math.max(...bandParagraphs.map((p) => p.box.y1)) : Math.min(...bandParagraphs.map((p) => p.box.y0));

  for (const page of pages) {
    if (!bandPages.has(page.pageNumber)) continue;
    const limitY = bandLimitYForPage(band, page.height, pages.length === 1, textEdge);
    const decs = bandDecorationsOf(page, ink, grids.get(page.pageNumber) ?? [], band, limitY);
    byPage.set(page.pageNumber, decs);
    for (const dec of decs) {
      let seen = keyPages.get(dec.key);
      if (!seen) {
        seen = new Set();
        keyPages.set(dec.key, seen);
      }
      seen.add(page.pageNumber);
    }
  }

  const minPages = bandPages.size >= 2 ? 2 : 1;
  const acceptedKeys = new Set<string>();
  for (const [key, seen] of keyPages) {
    if (seen.size >= minPages) acceptedKeys.add(key);
  }
  if (acceptedKeys.size === 0) return { shapes: [], filled: false };

  const samplePage = Math.min(...bandPages);
  const sampleDecs = (byPage.get(samplePage) ?? []).filter((dec) => acceptedKeys.has(dec.key)).slice(0, FURNITURE_MAX_SHAPES);
  if (sampleDecs.length === 0) return { shapes: [], filled: false };
  const emittedKeys = new Set(sampleDecs.map((dec) => dec.key));

  for (const [pageNumber, decs] of byPage) {
    let excluded = carried.get(pageNumber);
    for (const dec of decs) {
      if (!emittedKeys.has(dec.key)) continue;
      if (!excluded) {
        excluded = new Set();
        carried.set(pageNumber, excluded);
      }
      excluded.add(dec.source);
    }
  }
  const sourceShapes = sampleDecs.map((dec) => dec.shape);
  return {
    shapes: sampleDecs.map((dec) => pageShapeOf(dec.shape, dec.hull, null)),
    filled: bandCoveredByDarkFill(sourceShapes, bandParagraphs),
  };
}

/**
 * Extracts recurring vector shapes and rules that sit inside the running header and footer bands
 * so WordprocessingML carries them in `header1.xml` / `footer1.xml` instead of duplicating them in body paragraphs.
 */
export function extractFurnitureShapes(
  pages: readonly PdfPageContent[],
  ink: PageInk,
  grids: ReadonlyMap<number, readonly Box[]>,
  furniture: {
    header: readonly Paragraph[];
    footer: readonly Paragraph[];
    headerPages: ReadonlySet<number>;
    footerPages: ReadonlySet<number>;
  }
): FurnitureShapesResult {
  const carried = new Map<number, Set<PdfContentShape | PdfContentRule>>();
  const header = collectBandShapes({ band: 'header', pages, ink, grids, bandPages: furniture.headerPages, bandParagraphs: furniture.header, carried });
  const footer = collectBandShapes({ band: 'footer', pages, ink, grids, bandPages: furniture.footerPages, bandParagraphs: furniture.footer, carried });
  return {
    headerShapes: header.shapes,
    footerShapes: footer.shapes,
    carried,
    headerFilled: header.filled,
    footerFilled: footer.filled,
  };
}

const POINT_COORDINATES = 2;

/** The segments of a path with their coordinates taken from the corner of the hull. */
function relativePath(path: readonly number[], hull: Box): number[] {
  const out: number[] = [];
  let at = 0;
  while (at < path.length) {
    const code = path[at++];
    out.push(code);
    const count = COORDINATES_OF[code] ?? 0;
    for (let i = 0; i < count; i += POINT_COORDINATES) out.push(path[at + i] - hull.x0, path[at + i + 1] - hull.y0);
    at += count;
  }
  return out;
}

interface Group {
  box: Box;
  shapes: { shape: PdfContentShape; hull: Box }[];
}

/** Groups of shapes that stand one above the other with gaps no bigger than `GROUP_GAP`, top to bottom. */
function groupsOf(shapes: readonly PdfContentShape[]): Group[] {
  const hulls = shapes.map((shape) => ({ shape, hull: hullOf(shape) })).sort((a, b) => a.hull.y0 - b.hull.y0);
  const groups: Group[] = [];
  for (const entry of hulls) {
    const last = groups[groups.length - 1];
    if (last && entry.hull.y0 <= last.box.y1 + GROUP_GAP) {
      last.shapes.push(entry);
      last.box = { x0: Math.min(last.box.x0, entry.hull.x0), y0: last.box.y0, x1: Math.max(last.box.x1, entry.hull.x1), y1: Math.max(last.box.y1, entry.hull.y1) };
    } else {
      groups.push({ box: { ...entry.hull }, shapes: [entry] });
    }
  }
  return groups;
}

const isHost = (block: Block): block is ParagraphBlock | Extract<Block, { type: 'heading' }> => block.type === 'paragraph' || block.type === 'heading';

interface PageBlockIndex {
  byOriginPage: Map<number, number[]>;
  byPageOf: Map<number, number[]>;
  originMaxPages: Int32Array;
  originPrefixMax: Int32Array;
  pageOfMaxPages: Int32Array;
  pageOfPrefixMax: Int32Array;
}

function buildPrefixMaxIndex(maxByPage: Map<number, number>): { pages: Int32Array; prefixMax: Int32Array } {
  const pages = Int32Array.from(maxByPage.keys()).sort((a, b) => a - b);
  const prefixMax = new Int32Array(pages.length);
  let running = -1;
  for (let i = 0; i < pages.length; i++) {
    const idx = maxByPage.get(pages[i])!;
    if (idx > running) running = idx;
    prefixMax[i] = running;
  }
  return { pages, prefixMax };
}

function buildPageBlockIndex(origins: readonly (BlockOrigin | null)[], pageOf: readonly number[]): PageBlockIndex {
  const byOriginPage = new Map<number, number[]>();
  const byPageOf = new Map<number, number[]>();
  const originMax = new Map<number, number>();
  const pageOfMax = new Map<number, number>();

  for (let i = 0; i < origins.length; i++) {
    const origin = origins[i];
    if (origin !== null) {
      let list = byOriginPage.get(origin.pageNumber);
      if (!list) {
        list = [];
        byOriginPage.set(origin.pageNumber, list);
      }
      list.push(i);
      originMax.set(origin.pageNumber, i);
    }
  }
  for (let i = 0; i < pageOf.length; i++) {
    const page = pageOf[i];
    let list = byPageOf.get(page);
    if (!list) {
      list = [];
      byPageOf.set(page, list);
    }
    list.push(i);
    pageOfMax.set(page, i);
  }

  const originPrefix = buildPrefixMaxIndex(originMax);
  const pageOfPrefix = buildPrefixMaxIndex(pageOfMax);
  return {
    byOriginPage,
    byPageOf,
    originMaxPages: originPrefix.pages,
    originPrefixMax: originPrefix.prefixMax,
    pageOfMaxPages: pageOfPrefix.pages,
    pageOfPrefixMax: pageOfPrefix.prefixMax,
  };
}

/** Index immediately after the last block belonging to `pageNumber` (or an earlier page). */
function afterIndexedPage(pages: Int32Array, prefixMax: Int32Array, pageNumber: number): number {
  let lo = 0;
  let hi = pages.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pages[mid] <= pageNumber) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? prefixMax[lo - 1] + 1 : 0;
}

/** The index of the first paragraph or heading of the page that the group lies over, or -1. */
function hostOf(
  group: Group,
  pageIndices: readonly number[] | undefined,
  model: readonly Block[],
  origins: readonly (BlockOrigin | null)[]
): number {
  if (!pageIndices) return -1;
  for (let i = 0; i < pageIndices.length; i++) {
    const index = pageIndices[i];
    const block = model[index];
    const origin = origins[index];
    if (!origin || !isHost(block)) continue;
    const height = origin.box.y1 - origin.box.y0;
    const shared = Math.min(origin.box.y1, group.box.y1) - Math.max(origin.box.y0, group.box.y0);
    if (shared >= OVER_TEXT_SHARE * height && origin.box.x0 < group.box.x1 && group.box.x0 < origin.box.x1) {
      return index;
    }
  }
  return -1;
}

/** Where the paragraph of a figure goes: before the first block of the page that starts under the group, else after the page's last block. */
function figureIndex(
  group: Group,
  pageNumber: number,
  pageIndices: readonly number[] | undefined,
  origins: readonly (BlockOrigin | null)[],
  blockIndex: PageBlockIndex
): number {
  if (pageIndices) {
    const threshold = group.box.y1 - GROUP_GAP / 2;
    for (let i = 0; i < pageIndices.length; i++) {
      const index = pageIndices[i];
      const origin = origins[index];
      if (origin !== null && origin.box.y0 >= threshold) return index;
    }
  }
  return afterIndexedPage(blockIndex.originMaxPages, blockIndex.originPrefixMax, pageNumber);
}

interface PendingFigureInsertion {
  index: number;
  order: number;
  block: ParagraphBlock;
  columns: number;
  page: number;
}

function findFirstHost(
  pageIndices: readonly number[] | undefined,
  model: readonly Block[],
  allowFramed: boolean
): number {
  if (!pageIndices) return -1;
  for (let i = 0; i < pageIndices.length; i++) {
    const idx = pageIndices[i];
    const block = model[idx];
    if (isHost(block) && (allowFramed || !block.format?.frame)) return idx;
  }
  return -1;
}

function applyInsertionsInPlace(body: BodyBlocks, insertions: PendingFigureInsertion[]): void {
  if (insertions.length === 0) return;
  const { model, columnsOf, origins, pageOf } = body;
  // Single O(B + K) backward merge in-place, preserving page order for groups sharing an insertion index.
  insertions.sort((a, b) => a.index - b.index || a.order - b.order);
  const oldLen = model.length;
  const totalLen = oldLen + insertions.length;
  model.length = totalLen;
  columnsOf.length = totalLen;
  origins.length = totalLen;
  pageOf.length = totalLen;
  let read = oldLen - 1;
  let write = totalLen - 1;
  for (let ins = insertions.length - 1; ins >= 0; ins--) {
    const entry = insertions[ins];
    while (read >= entry.index) {
      model[write] = model[read];
      columnsOf[write] = columnsOf[read];
      origins[write] = origins[read];
      pageOf[write] = pageOf[read];
      read--;
      write--;
    }
    model[write] = entry.block;
    columnsOf[write] = entry.columns;
    origins[write] = null;
    pageOf[write] = entry.page;
    write--;
  }
}

/**
 * Hangs the uncarried shapes of the pages on the blocks of `body`, adding a paragraph for each figure (or, when `keepPages` is set,
 * anchoring every shape to the page itself on a non-framed paragraph of that page so no spacer alters the page's flow height).
 * Its arrays run in step, and stay in step. `grids` are the boxes of the tables each page draws (their rules are the tables' own).
 */
export function hangShapes(
  body: BodyBlocks,
  pages: readonly PdfPageContent[],
  ink: PageInk,
  grids: ReadonlyMap<number, readonly Box[]>,
  keepPages = false,
  carried?: ReadonlyMap<number, ReadonlySet<PdfContentShape | PdfContentRule>>
): void {
  const { model, columnsOf, origins, pageOf } = body;
  const blockIndex = buildPageBlockIndex(origins, pageOf);
  const insertions: PendingFigureInsertion[] = [];
  if (keepPages) {
    for (const page of pages) {
      const decorations = decorationsOf(page, ink, grids.get(page.pageNumber) ?? [], carried?.get(page.pageNumber));
      if (decorations.length === 0) continue;
      const anchored = decorations.map((shape) => pageShapeOf(shape, hullOf(shape), null));
      const host = findFirstHost(blockIndex.byPageOf.get(page.pageNumber), model, false);
      if (host >= 0) {
        const target = model[host] as ParagraphBlock | HeadingBlock;
        target.shapes = [...(target.shapes ?? []), ...anchored];
        continue;
      }
      const index = afterIndexedPage(blockIndex.pageOfMaxPages, blockIndex.pageOfPrefixMax, page.pageNumber);
      const block: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', shapes: anchored, spacerPt: 0 };
      const columns = index > 0 && pageOf[index - 1] === page.pageNumber ? columnsOf[index - 1] : 1;
      insertions.push({ index, order: insertions.length, block, columns, page: page.pageNumber });
    }
  } else {
    for (const page of pages) {
      const pageIndices = blockIndex.byOriginPage.get(page.pageNumber);
      for (const group of groupsOf(decorationsOf(page, ink, grids.get(page.pageNumber) ?? [], carried?.get(page.pageNumber)))) {
        const host = hostOf(group, pageIndices, model, origins);
        if (host >= 0) {
          const block = model[host] as ParagraphBlock;
          const top = (origins[host] as BlockOrigin).box.y0;
          block.shapes = [...(block.shapes ?? []), ...group.shapes.map(({ shape, hull }) => pageShapeOf(shape, hull, top))];
          continue;
        }
        const height = group.box.y1 - group.box.y0;
        if (height > FIGURE_MAX_SHARE * page.height) {
          // A frame or a backdrop holds no height open: it hangs on the first paragraph of its page and keeps its place on the page.
          const first = findFirstHost(pageIndices, model, true);
          if (first >= 0) {
            const target = model[first] as ParagraphBlock;
            target.shapes = [...(target.shapes ?? []), ...group.shapes.map(({ shape, hull }) => pageShapeOf(shape, hull, null))];
          }
          continue;
        }
        const index = figureIndex(group, page.pageNumber, pageIndices, origins, blockIndex);
        const block: ParagraphBlock = { type: 'paragraph', runs: [], rtl: false, align: 'left', shapes: group.shapes.map(({ shape, hull }) => pageShapeOf(shape, hull, group.box.y0)), spacerPt: height };
        insertions.push({ index, order: insertions.length, block, columns: columnsOf[Math.min(index, columnsOf.length - 1)] ?? 1, page: page.pageNumber });
      }
    }
  }
  applyInsertionsInPlace(body, insertions);
}
