/**
 * Recursive XY-Cut+ Document Layout Analysis (DLA) Engine
 *
 * Implements:
 * 1. Recursive spatial projection profile analysis across horizontal (X) and vertical (Y) axes (Ha, Haralick 1995).
 * 2. Multi-column document layout decomposition and column boundary discovery.
 * 3. Topological reading order determination (Header -> Col 1 Top-Down -> Col 2 Top-Down -> Footer).
 * 4. Semantic block classification (heading, paragraph, table, figure, caption, header, footer).
 */

export interface DlaBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  confidence?: number;
  fontSize?: number;
  isBold?: boolean;
}

export type DlaBlockType =
  | 'header'
  | 'footer'
  | 'heading'
  | 'paragraph'
  | 'list_item'
  | 'table'
  | 'figure'
  | 'caption';

export interface DlaLayoutRegion {
  /** Raw model label name (for example `section_header`, `table`, `picture`). */
  label: string;
  /** Mapped semantic DLA block type. */
  blockType: DlaBlockType;
  /** Detection confidence score in `[0, 1]`. */
  score: number;
  /** Region box in page pixel coordinates. */
  bbox: DlaBoundingBox;
}

export interface DlaBlock {
  id: string;
  type: DlaBlockType;
  bbox: DlaBoundingBox;
  text: string;
  /** Mean confidence of the boxes the block was built from; absent when none of them carries one. */
  confidence?: number;
  readingOrder: number;
  columnIndex: number;
  lineCount: number;
  items?: DlaBoundingBox[];
  /** Raw learned model label when this block was classified by the learned layout tier. */
  learnedLabel?: string;
}

export interface DlaPageLayout {
  pageNumber: number;
  width: number;
  height: number;
  columnCount: number;
  blocks: DlaBlock[];
  fullText: string;
}

/** Mean of the confidences the boxes carry, or undefined when none does; nothing is made up. */
function meanBoxConfidence(boxes: readonly DlaBoundingBox[]): number | undefined {
  const confidences = boxes.map((b) => b.confidence).filter((c): c is number => typeof c === 'number');
  if (confidences.length === 0) return undefined;
  return confidences.reduce((a, b) => a + b, 0) / confidences.length;
}

export interface DlaOptions {
  minColumnGap?: number;
  minParagraphGap?: number;
  headerRatio?: number;
  footerRatio?: number;
}

/**
 * Computes bounding box enclosing all input boxes.
 */
function computeEnclosingBox(boxes: DlaBoundingBox[]): DlaBoundingBox {
  if (boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const b of boxes) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }

  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/**
 * Finds projection valleys (zero-occupancy gaps) along an axis.
 */
function findValleys(
  projection: number[],
  minGap: number
): { start: number; end: number; mid: number }[] {
  const valleys: { start: number; end: number; mid: number }[] = [];
  let inGap = false;
  let gapStart = 0;

  for (let i = 0; i < projection.length; i++) {
    const isOccupied = projection[i] > 0;
    if (!isOccupied && !inGap) {
      inGap = true;
      gapStart = i;
    } else if (isOccupied && inGap) {
      inGap = false;
      const gapWidth = i - gapStart;
      if (gapWidth >= minGap) {
        valleys.push({
          start: gapStart,
          end: i,
          mid: Math.floor((gapStart + i) / 2),
        });
      }
    }
  }

  return valleys;
}

/**
 * Recursive XY-Cut tree node
 */
interface XyNode {
  bbox: DlaBoundingBox;
  boxes: DlaBoundingBox[];
  children?: XyNode[];
  cutDirection?: 'X' | 'Y' | 'LEAF';
}

/**
 * Executes recursive XY-Cut on a collection of bounding boxes within a rectangular region.
 */
function recursiveXyCut(
  boxes: DlaBoundingBox[],
  region: DlaBoundingBox,
  minColGap: number,
  minRowGap: number,
  depth: number = 0
): XyNode {
  if (boxes.length <= 1 || depth > 10) {
    return {
      bbox: computeEnclosingBox(boxes),
      boxes,
      cutDirection: 'LEAF',
    };
  }

  const w = Math.ceil(region.width);
  const h = Math.ceil(region.height);
  if (w <= 0 || h <= 0) {
    return { bbox: region, boxes, cutDirection: 'LEAF' };
  }

  // 1. Try X-Cut (Vertical projection to find columns)
  const xProj = new Array(w).fill(0);
  for (const b of boxes) {
    const startX = Math.max(0, Math.floor(b.x - region.x));
    const endX = Math.min(w, Math.ceil(b.x + b.width - region.x));
    for (let x = startX; x < endX; x++) {
      xProj[x]++;
    }
  }

  const xValleys = findValleys(xProj, minColGap);
  if (xValleys.length > 0) {
    // Partition boxes by X cuts
    const cuts = [0, ...xValleys.map((v) => v.mid), w];
    const children: XyNode[] = [];

    for (let c = 0; c < cuts.length - 1; c++) {
      const segStart = region.x + cuts[c];
      const segEnd = region.x + cuts[c + 1];
      const segBoxes = boxes.filter(
        (b) => b.x + b.width / 2 >= segStart && b.x + b.width / 2 < segEnd
      );

      if (segBoxes.length > 0) {
        const segRegion: DlaBoundingBox = {
          x: segStart,
          y: region.y,
          width: segEnd - segStart,
          height: region.height,
        };
        children.push(
          recursiveXyCut(segBoxes, segRegion, minColGap, minRowGap, depth + 1)
        );
      }
    }

    if (children.length > 1) {
      return {
        bbox: computeEnclosingBox(boxes),
        boxes,
        children,
        cutDirection: 'X',
      };
    }
  }

  // 2. Try Y-Cut (Horizontal projection to find rows / paragraphs)
  const yProj = new Array(h).fill(0);
  for (const b of boxes) {
    const startY = Math.max(0, Math.floor(b.y - region.y));
    const endY = Math.min(h, Math.ceil(b.y + b.height - region.y));
    for (let y = startY; y < endY; y++) {
      yProj[y]++;
    }
  }

  const yValleys = findValleys(yProj, minRowGap);
  if (yValleys.length > 0) {
    const cuts = [0, ...yValleys.map((v) => v.mid), h];
    const children: XyNode[] = [];

    for (let c = 0; c < cuts.length - 1; c++) {
      const segStart = region.y + cuts[c];
      const segEnd = region.y + cuts[c + 1];
      const segBoxes = boxes.filter(
        (b) => b.y + b.height / 2 >= segStart && b.y + b.height / 2 < segEnd
      );

      if (segBoxes.length > 0) {
        const segRegion: DlaBoundingBox = {
          x: region.x,
          y: segStart,
          width: region.width,
          height: segEnd - segStart,
        };
        children.push(
          recursiveXyCut(segBoxes, segRegion, minColGap, minRowGap, depth + 1)
        );
      }
    }

    if (children.length > 1) {
      return {
        bbox: computeEnclosingBox(boxes),
        boxes,
        children,
        cutDirection: 'Y',
      };
    }
  }

  // Atomic leaf block
  return {
    bbox: computeEnclosingBox(boxes),
    boxes,
    cutDirection: 'LEAF',
  };
}

/**
 * Collects leaf blocks from the XY-Cut tree.
 */
function collectLeafNodes(node: XyNode): DlaBoundingBox[][] {
  if (node.cutDirection === 'LEAF' || !node.children || node.children.length === 0) {
    return [node.boxes];
  }

  const leaves: DlaBoundingBox[][] = [];
  for (const child of node.children) {
    leaves.push(...collectLeafNodes(child));
  }
  return leaves;
}

/**
 * Analyzes and extracts Document Layout Analysis (DLA) structure from a page.
 */
export function analyzeDocumentLayout(
  boxes: DlaBoundingBox[],
  pageWidth: number,
  pageHeight: number,
  options: DlaOptions = {}
): DlaPageLayout {
  if (boxes.length === 0) {
    return {
      pageNumber: 1,
      width: pageWidth,
      height: pageHeight,
      columnCount: 1,
      blocks: [],
      fullText: '',
    };
  }

  const {
    minColumnGap = 20,
    minParagraphGap = 10,
    headerRatio = 0.08,
    footerRatio = 0.08,
  } = options;

  const headerCutoff = pageHeight * headerRatio;
  const footerCutoff = pageHeight * (1.0 - footerRatio);

  // 1. Separate headers and footers from main body content
  const headerBoxes: DlaBoundingBox[] = [];
  const footerBoxes: DlaBoundingBox[] = [];
  const bodyBoxes: DlaBoundingBox[] = [];

  for (const b of boxes) {
    const centerY = b.y + b.height / 2;
    if (centerY <= headerCutoff) {
      headerBoxes.push(b);
    } else if (centerY >= footerCutoff) {
      footerBoxes.push(b);
    } else {
      bodyBoxes.push(b);
    }
  }

  // 2. Perform Recursive XY-Cut on body content
  const pageBox: DlaBoundingBox = {
    x: 0,
    y: headerCutoff,
    width: pageWidth,
    height: footerCutoff - headerCutoff,
  };

  const xyTree = recursiveXyCut(bodyBoxes, pageBox, minColumnGap, minParagraphGap);
  const leafClusters = collectLeafNodes(xyTree);

  function findMaxColumns(node: XyNode): number {
    let max = node.cutDirection === 'X' && node.children ? node.children.length : 1;
    if (node.children) {
      for (const child of node.children) {
        max = Math.max(max, findMaxColumns(child));
      }
    }
    return max;
  }

  const detectedColumns = findMaxColumns(xyTree);

  // 4. Assemble semantic DLA blocks
  const allBlocks: DlaBlock[] = [];
  let blockCounter = 1;

  // 4a. Header block
  if (headerBoxes.length > 0) {
    const sorted = [...headerBoxes].sort((a, b) => a.x - b.x);
    const text = sorted.map((b) => b.text || '').filter(Boolean).join(' ');
    allBlocks.push({
      id: `block_header_${blockCounter++}`,
      type: 'header',
      bbox: computeEnclosingBox(headerBoxes),
      text,
      confidence: meanBoxConfidence(headerBoxes),
      readingOrder: 1,
      columnIndex: 0,
      lineCount: 1,
      items: sorted,
    });
  }

  // 4b. Body blocks sorted by reading order: Column left-to-right, then Y top-to-bottom
  const clusterBoxesWithMeta = leafClusters
    .filter((cluster) => cluster.length > 0)
    .map((cluster) => {
      const bbox = computeEnclosingBox(cluster);
      const colIdx = Math.min(
        detectedColumns - 1,
        Math.floor((bbox.x / pageWidth) * detectedColumns)
      );
      return { cluster, bbox, colIdx };
    });

  // Sort by Column first, then Y position
  clusterBoxesWithMeta.sort((a, b) => {
    if (a.colIdx !== b.colIdx) return a.colIdx - b.colIdx;
    return a.bbox.y - b.bbox.y;
  });

  // Calculate median font size for heading classification
  const fontSizes = boxes
    .map((b) => b.fontSize)
    .filter((s): s is number => typeof s === 'number' && s > 0);
  const medianFontSize =
    fontSizes.length > 0
      ? fontSizes.sort((a, b) => a - b)[Math.floor(fontSizes.length / 2)]
      : 12;

  for (const { cluster, bbox, colIdx } of clusterBoxesWithMeta) {
    // Sort cluster items into reading lines
    const sortedItems = [...cluster].sort((a, b) => {
      const dy = a.y - b.y;
      if (Math.abs(dy) > 4) return dy;
      return a.x - b.x;
    });

    const text = sortedItems
      .map((b) => b.text || '')
      .filter(Boolean)
      .join(' ')
      .trim();

    if (!text) continue;

    // Semantic block classification
    let type: DlaBlockType = 'paragraph';
    const firstItem = sortedItems[0];

    if (
      (firstItem.fontSize && firstItem.fontSize >= medianFontSize * 1.25) ||
      (firstItem.isBold && sortedItems.length <= 2 && text.length < 80)
    ) {
      type = 'heading';
    } else if (text.startsWith('•') || text.startsWith('-') || /^\d+\.\s/.test(text)) {
      type = 'list_item';
    } else if (
      sortedItems.length >= 4 &&
      Math.abs(bbox.width - pageWidth * 0.8) < 100 &&
      sortedItems.some((s) => s.text?.includes('|') || s.text?.includes('\t'))
    ) {
      type = 'table';
    }

    const avgConfidence = meanBoxConfidence(sortedItems);

    allBlocks.push({
      id: `block_${blockCounter++}`,
      type,
      bbox,
      text,
      confidence: avgConfidence,
      readingOrder: allBlocks.length + 1,
      columnIndex: colIdx,
      lineCount: Math.max(1, Math.round(bbox.height / Math.max(8, medianFontSize * 1.2))),
      items: sortedItems,
    });
  }

  // 4c. Footer block
  if (footerBoxes.length > 0) {
    const sorted = [...footerBoxes].sort((a, b) => a.x - b.x);
    const text = sorted.map((b) => b.text || '').filter(Boolean).join(' ');
    allBlocks.push({
      id: `block_footer_${blockCounter++}`,
      type: 'footer',
      bbox: computeEnclosingBox(footerBoxes),
      text,
      confidence: meanBoxConfidence(footerBoxes),
      readingOrder: allBlocks.length + 1,
      columnIndex: 0,
      lineCount: 1,
      items: sorted,
    });
  }

  // Re-assign 1-based sequential reading order
  allBlocks.forEach((block, idx) => {
    block.readingOrder = idx + 1;
  });

  const fullText = allBlocks.map((b) => b.text).join('\n\n');

  return {
    pageNumber: 1,
    width: pageWidth,
    height: pageHeight,
    columnCount: detectedColumns,
    blocks: allBlocks,
    fullText,
  };
}

const MAX_FUSION_REGIONS = 512;
const MIN_BOX_REGION_OVERLAP = 0.3;
const DUPLICATE_FIGURE_IOU = 0.8;
const MAX_BLOCK_PROJECTION_EXTENT = 100_000;
const MAX_BLOCK_XY_DEPTH = 10;

function intersectionArea(a: DlaBoundingBox, b: DlaBoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function boundingBoxIoU(a: DlaBoundingBox, b: DlaBoundingBox): number {
  const inter = intersectionArea(a, b);
  if (inter <= 0) return 0;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function clampRegionBox(region: DlaLayoutRegion, pageWidth: number, pageHeight: number): DlaLayoutRegion | null {
  const x1 = Math.max(0, Math.min(pageWidth, region.bbox.x));
  const y1 = Math.max(0, Math.min(pageHeight, region.bbox.y));
  const x2 = Math.max(0, Math.min(pageWidth, region.bbox.x + region.bbox.width));
  const y2 = Math.max(0, Math.min(pageHeight, region.bbox.y + region.bbox.height));
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return null;
  if (x2 <= x1 || y2 <= y1) return null;
  return {
    ...region,
    bbox: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
  };
}

function pickRegionForBox(box: DlaBoundingBox, regions: readonly DlaLayoutRegion[]): number {
  const boxArea = box.width * box.height;
  if (boxArea <= 0) return -1;
  let bestIdx = -1;
  let bestOverlap = 0;
  let bestArea = Infinity;
  let bestScore = -1;
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    const overlap = intersectionArea(box, region.bbox) / boxArea;
    if (overlap < MIN_BOX_REGION_OVERLAP) continue;
    const regionArea = region.bbox.width * region.bbox.height;
    const betterOverlap = overlap > bestOverlap + 0.05;
    const tiedOverlap = Math.abs(overlap - bestOverlap) <= 0.05;
    const significantlyTighter = tiedOverlap && regionArea < bestArea * 0.8;
    const similarArea = tiedOverlap && regionArea >= bestArea * 0.8 && regionArea <= bestArea * 1.25;
    const higherScore = similarArea && region.score > bestScore;
    if (bestIdx === -1 || betterOverlap || significantlyTighter || higherScore) {
      bestIdx = i;
      bestOverlap = overlap;
      bestArea = regionArea;
      bestScore = region.score;
    }
  }
  return bestIdx;
}

function sortBoxesReadingOrder(items: readonly DlaBoundingBox[]): DlaBoundingBox[] {
  return [...items].sort((a, b) => {
    const dy = a.y - b.y;
    if (Math.abs(dy) > 4) return dy;
    return a.x - b.x;
  });
}

function findAxisValleys(
  blocks: readonly DlaBlock[],
  axis: 'x' | 'y',
  minGap: number
): { origin: number; extent: number; valleys: Array<{ start: number; end: number; mid: number }> } | null {
  const span = computeEnclosingBox(blocks.map((b) => b.bbox));
  const origin = axis === 'x' ? span.x : span.y;
  const extent = Math.ceil(axis === 'x' ? span.width : span.height);
  if (extent <= 0 || extent > MAX_BLOCK_PROJECTION_EXTENT) return null;

  const proj = new Array<number>(extent).fill(0);
  for (const block of blocks) {
    const pos = axis === 'x' ? block.bbox.x : block.bbox.y;
    const size = axis === 'x' ? block.bbox.width : block.bbox.height;
    const start = Math.max(0, Math.floor(pos - origin));
    const end = Math.min(extent, Math.ceil(pos + size - origin));
    for (let i = start; i < end; i++) proj[i]++;
  }
  const valleys = findValleys(proj, minGap);
  return valleys.length > 0 ? { origin, extent, valleys } : null;
}

function splitBlocksByAxis(blocks: readonly DlaBlock[], axis: 'x' | 'y', minGap: number): DlaBlock[][] | null {
  const found = findAxisValleys(blocks, axis, minGap);
  if (!found) return null;
  const cuts = found.valleys.map((v) => found.origin + v.mid);
  const groups: DlaBlock[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const block of blocks) {
    const center = axis === 'x' ? block.bbox.x + block.bbox.width / 2 : block.bbox.y + block.bbox.height / 2;
    let bucket = 0;
    while (bucket < cuts.length && center >= cuts[bucket]) bucket++;
    groups[bucket].push(block);
  }
  const nonEmpty = groups.filter((g) => g.length > 0);
  return nonEmpty.length > 1 ? nonEmpty : null;
}

function chooseBestBinaryYSplit(
  blocks: readonly DlaBlock[],
  minColumnGap: number,
  minRowGap: number
): [DlaBlock[], DlaBlock[]] | null {
  const found = findAxisValleys(blocks, 'y', Math.max(1, Math.min(minRowGap, 4)));
  if (!found) return null;

  const xSpan = computeEnclosingBox(blocks.map((b) => b.bbox)).width;
  let bestSplit: [DlaBlock[], DlaBlock[]] | null = null;
  let bestScore = -1;

  for (const valley of found.valleys) {
    const cutY = found.origin + valley.mid;
    const above = blocks.filter((b) => b.bbox.y + b.bbox.height / 2 < cutY);
    const below = blocks.filter((b) => b.bbox.y + b.bbox.height / 2 >= cutY);
    if (above.length === 0 || below.length === 0) continue;

    const aboveSplitsX = above.length > 1 && splitBlocksByAxis(above, 'x', minColumnGap) !== null;
    const belowSplitsX = below.length > 1 && splitBlocksByAxis(below, 'x', minColumnGap) !== null;
    const multiColBlocks = (aboveSplitsX ? above.length : 0) + (belowSplitsX ? below.length : 0);
    const isolatesWideBanner =
      above.every((b) => b.bbox.width > xSpan * 0.5) || below.every((b) => b.bbox.width > xSpan * 0.5);
    const gapWidth = valley.end - valley.start;
    // Prefer splits that immediately unlock the largest intact multi-column band; otherwise peel off full-width banners first.
    const score = multiColBlocks * 1_000_000 + (isolatesWideBanner ? 100_000 : 0) + gapWidth;
    if (score > bestScore) {
      bestScore = score;
      bestSplit = [above, below];
    }
  }
  return bestSplit;
}

/**
 * Orders segmented body blocks using recursive block-level XY-Cut: attempts vertical column cuts
 * first, and when a full-width banner (such as a title or wide table) bridges the gutter, picks the
 * binary horizontal split that preserves the largest intact multi-column band below or above it.
 */
function orderBodyBlocks(
  blocks: readonly DlaBlock[],
  minColumnGap: number,
  minRowGap: number,
  depth: number = 0
): { ordered: DlaBlock[]; maxColumns: number } {
  if (blocks.length <= 1 || depth > MAX_BLOCK_XY_DEPTH) {
    const ordered = [...blocks].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
    for (const block of ordered) block.columnIndex = 0;
    return { ordered, maxColumns: 1 };
  }

  const xGroups = splitBlocksByAxis(blocks, 'x', minColumnGap);
  if (xGroups) {
    let maxColumns = xGroups.length;
    const ordered: DlaBlock[] = [];
    for (let col = 0; col < xGroups.length; col++) {
      const sub = orderBodyBlocks(xGroups[col], minColumnGap, minRowGap, depth + 1);
      if (sub.maxColumns === 1) {
        for (const block of sub.ordered) block.columnIndex = col;
      }
      maxColumns = Math.max(maxColumns, sub.maxColumns);
      ordered.push(...sub.ordered);
    }
    return { ordered, maxColumns };
  }

  const ySplit = chooseBestBinaryYSplit(blocks, minColumnGap, minRowGap);
  if (ySplit) {
    const top = orderBodyBlocks(ySplit[0], minColumnGap, minRowGap, depth + 1);
    const bottom = orderBodyBlocks(ySplit[1], minColumnGap, minRowGap, depth + 1);
    return {
      ordered: [...top.ordered, ...bottom.ordered],
      maxColumns: Math.max(top.maxColumns, bottom.maxColumns),
    };
  }

  const ordered = [...blocks].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  for (const block of ordered) block.columnIndex = 0;
  return { ordered, maxColumns: 1 };
}

function isDuplicateEmptyFigure(
  idx: number,
  regions: readonly DlaLayoutRegion[],
  buckets: readonly DlaBoundingBox[][]
): boolean {
  const candidate = regions[idx];
  if (candidate.blockType !== 'figure' || buckets[idx].length > 0) return false;
  for (let j = 0; j < regions.length; j++) {
    if (j === idx || buckets[j].length === 0) continue;
    if (regions[j].score >= candidate.score && boundingBoxIoU(candidate.bbox, regions[j].bbox) >= DUPLICATE_FIGURE_IOU) {
      return true;
    }
  }
  return false;
}

function buildRegionBlock(
  region: DlaLayoutRegion,
  assigned: readonly DlaBoundingBox[],
  blockIndex: number,
  medianFontSize: number
): DlaBlock | null {
  const sortedItems = sortBoxesReadingOrder(assigned);
  const text = sortedItems
    .map((b) => b.text || '')
    .filter(Boolean)
    .join(' ')
    .trim();
  if (!text && region.blockType !== 'figure') return null;
  const bbox = sortedItems.length > 0 ? computeEnclosingBox(sortedItems) : region.bbox;
  return {
    id: `block_learned_${blockIndex}`,
    type: region.blockType,
    bbox,
    text,
    confidence: meanBoxConfidence(sortedItems) ?? region.score,
    readingOrder: 0,
    columnIndex: 0,
    lineCount: sortedItems.length > 0 ? Math.max(1, Math.round(bbox.height / Math.max(8, medianFontSize * 1.2))) : 0,
    items: sortedItems,
    learnedLabel: region.label,
  };
}

/**
 * Fuses learned layout regions (for example from the optional ONNX Heron layout tier, policy decision 548) with OCR
 * bounding boxes to produce semantic DLA blocks in topological reading order. Falls back to `analyzeDocumentLayout`
 * when no valid learned regions are supplied, and preserves any OCR boxes outside learned regions via XY-Cut fallback.
 */
export function analyzeDocumentLayoutWithRegions(
  boxes: DlaBoundingBox[],
  pageWidth: number,
  pageHeight: number,
  regions: readonly DlaLayoutRegion[],
  options: DlaOptions = {}
): DlaPageLayout {
  const validRegions: DlaLayoutRegion[] = [];
  for (const region of regions) {
    if (validRegions.length >= MAX_FUSION_REGIONS) break;
    const clamped = clampRegionBox(region, pageWidth, pageHeight);
    if (clamped) validRegions.push(clamped);
  }
  if (validRegions.length === 0) {
    return analyzeDocumentLayout(boxes, pageWidth, pageHeight, options);
  }

  const buckets: DlaBoundingBox[][] = validRegions.map(() => []);
  const orphans: DlaBoundingBox[] = [];
  for (const box of boxes) {
    const regionIdx = pickRegionForBox(box, validRegions);
    if (regionIdx >= 0) buckets[regionIdx].push(box);
    else orphans.push(box);
  }

  const fontSizes = boxes
    .map((b) => b.fontSize)
    .filter((s): s is number => typeof s === 'number' && s > 0)
    .sort((a, b) => a - b);
  const medianFontSize = fontSizes.length > 0 ? fontSizes[Math.floor(fontSizes.length / 2)] : 12;

  const fused: DlaBlock[] = [];
  let blockCounter = 1;
  for (let i = 0; i < validRegions.length; i++) {
    if (isDuplicateEmptyFigure(i, validRegions, buckets)) continue;
    const block = buildRegionBlock(validRegions[i], buckets[i], blockCounter, medianFontSize);
    if (block) {
      fused.push(block);
      blockCounter++;
    }
  }

  if (orphans.length > 0) {
    const fallback = analyzeDocumentLayout(orphans, pageWidth, pageHeight, options);
    for (const block of fallback.blocks) {
      fused.push({ ...block, id: `block_orphan_${blockCounter++}` });
    }
  }

  const headers = fused.filter((b) => b.type === 'header').sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  const footers = fused.filter((b) => b.type === 'footer').sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  const body = fused.filter((b) => b.type !== 'header' && b.type !== 'footer');
  const { ordered: orderedBody, maxColumns: columnCount } = orderBodyBlocks(
    body,
    options.minColumnGap ?? 20,
    options.minParagraphGap ?? 10
  );

  const ordered = [...headers, ...orderedBody, ...footers];
  ordered.forEach((block, idx) => {
    block.readingOrder = idx + 1;
  });

  return {
    pageNumber: 1,
    width: pageWidth,
    height: pageHeight,
    columnCount,
    blocks: ordered,
    fullText: ordered
      .map((b) => b.text)
      .filter(Boolean)
      .join('\n\n'),
  };
}
