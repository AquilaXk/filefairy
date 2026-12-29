import { rowTolerantHeight } from './ocr-geometry';
import { detectBorderlessTablesFromLines } from './ocr-ruled-table';
import type { OcrLineBlock, OcrWord } from './ocr-pdf-combiner';

export interface ColumnGutter {
  start: number;
  end: number;
  mid: number;
  width: number;
}

interface BlockPair {
  original: OcrLineBlock;
  geo: OcrLineBlock;
}

interface ColumnSection {
  minY: number;
  blocks: OcrLineBlock[];
}

interface SpanningBandPair {
  top: number;
  bottom: number;
  pairs: BlockPair[];
}

const STRONG_RTL_CHAR =
  /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const STRONG_LTR_CHAR = /[A-Za-z\u00C0-\u024F\u0400-\u04FF\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF]/;
const DIGIT_TOKEN_CHAR = /[0-9\u0660-\u0669\u06F0-\u06F9]/;
const BORDERLESS_TABLE_COVER_SHARE = 0.8;
const EXPLICIT_TABLE_COVER_SHARE = 0.5;
/** Maximum recursion depth for clean-room bounded recursive XY-cut multi-column ordering (policy decision 649). */
const XY_CUT_MAX_DEPTH = 4;
const XY_CUT_MIN_COL_GAP_FLOOR = 10;
const XY_CUT_MIN_COL_GAP_CAP = 28;
const XY_CUT_MIN_COL_GAP_LINE_FACTOR = 0.35;
const XY_CUT_MIN_COL_GAP_SPAN_SHARE = 0.02;
const XY_CUT_SPANNING_BAND_WIDTH_SHARE = 0.55;
const XY_CUT_Y_GAP_LINE_FACTOR = 0.9;
const XY_CUT_STRONG_Y_GAP_LINE_FACTOR = 1.8;
/** Minimum share of region span a middle spanning block must cover to slice columns vertically (narrow inset captions stay floating). */
const MIDDLE_BAND_SLICE_MIN_WIDTH_SHARE = 0.45;

function isRtlText(text: string): boolean {
  let rtl = 0;
  let ltr = 0;
  for (const ch of text) {
    if (STRONG_RTL_CHAR.test(ch)) rtl++;
    else if (STRONG_LTR_CHAR.test(ch)) ltr++;
  }
  return rtl > 0 && rtl >= ltr;
}

function isRtlDocument(blocks: readonly OcrLineBlock[]): boolean {
  let rtl = 0;
  let ltr = 0;
  for (const block of blocks) {
    for (const ch of block.text || '') {
      if (STRONG_RTL_CHAR.test(ch)) rtl++;
      else if (STRONG_LTR_CHAR.test(ch)) ltr++;
    }
  }
  return rtl > 0 && rtl >= ltr;
}

function reorderVisualRtlWords(words: OcrWord[]): OcrWord[] {
  const rtlWords = words.filter((w) => w?.bbox && isRtlText(w.text || ''));
  if (rtlWords.length < 2) return words;
  // Already in logical right-to-left order when RTL words step right-to-left.
  if (rtlWords[0].bbox.x >= rtlWords[rtlWords.length - 1].bbox.x) return words;
  const descending = [...words].sort((a, b) => b.bbox.x - a.bbox.x);
  // Keep contiguous embedded LTR+digit runs (containing at least one strong LTR char) in left-to-right order inside an RTL line.
  const ordered: OcrWord[] = [];
  let i = 0;
  while (i < descending.length) {
    const text = descending[i].text || '';
    const isLtrOrDigit = !STRONG_RTL_CHAR.test(text) && (STRONG_LTR_CHAR.test(text) || DIGIT_TOKEN_CHAR.test(text));
    if (!isLtrOrDigit) {
      ordered.push(descending[i]);
      i++;
      continue;
    }
    const start = i;
    let hasStrongLtr = false;
    while (i < descending.length) {
      const t = descending[i].text || '';
      if (STRONG_RTL_CHAR.test(t) || (!STRONG_LTR_CHAR.test(t) && !DIGIT_TOKEN_CHAR.test(t))) break;
      if (STRONG_LTR_CHAR.test(t)) hasStrongLtr = true;
      i++;
    }
    const slice = descending.slice(start, i);
    ordered.push(...(hasStrongLtr && slice.length > 1 ? slice.reverse() : slice));
  }
  return ordered;
}

function normalizeRtlBlockWords(block: OcrLineBlock): OcrLineBlock {
  if (!block.words || block.words.length < 2 || !isRtlText(block.text || '')) return block;
  const reordered = reorderVisualRtlWords(block.words);
  if (reordered === block.words) return block;
  const joinedBefore = block.words.map((w) => w.text.trim()).filter(Boolean).join(' ');
  const text = block.text.trim() === joinedBefore ? reordered.map((w) => w.text.trim()).filter(Boolean).join(' ') : block.text;
  return { ...block, text, words: reordered };
}

function explicitRotationAngle(b: OcrLineBlock): number | undefined {
  if (!b?.bbox) return undefined;
  if (b.angleDegrees !== undefined && Number.isFinite(b.angleDegrees)) {
    return (b.angleDegrees * Math.PI) / 180;
  }
  if (b.bbox.rotationRadians !== undefined && Number.isFinite(b.bbox.rotationRadians)) {
    return b.bbox.rotationRadians;
  }
  if (b.bbox.rotationDegrees !== undefined && Number.isFinite(b.bbox.rotationDegrees)) {
    return (b.bbox.rotationDegrees * Math.PI) / 180;
  }
  if (b.bbox.rotation !== undefined && Number.isFinite(b.bbox.rotation)) {
    return (b.bbox.rotation * Math.PI) / 180;
  }
  if (b.bbox.angle !== undefined && Number.isFinite(b.bbox.angle)) {
    return (b.bbox.angle * Math.PI) / 180;
  }
  return undefined;
}

function estimateBaselineAngle(b: OcrLineBlock): number | undefined {
  if (!b?.words || b.words.length < 2) return undefined;
  const first = b.words[0];
  const last = b.words[b.words.length - 1];
  if (!first?.bbox || !last?.bbox) return undefined;
  const firstX = first.bbox.x + first.bbox.width / 2;
  const lastX = last.bbox.x + last.bbox.width / 2;
  const [left, right] = firstX <= lastX ? [first, last] : [last, first];
  const dx = right.bbox.x + right.bbox.width / 2 - (left.bbox.x + left.bbox.width / 2);
  if (dx < 30) return undefined;
  const dy = right.bbox.y + right.bbox.height / 2 - (left.bbox.y + left.bbox.height / 2);
  const angle = Math.atan2(dy, dx);
  return Math.abs(angle) <= Math.PI / 4 ? angle : undefined;
}

/**
 * Extracts dominant skew/rotation angle in radians from OCR line blocks
 * using explicit rotation/angle properties or estimated line baselines.
 */
export function extractDominantRotationRadians(blocks: OcrLineBlock[]): number {
  if (!blocks || blocks.length === 0) return 0;
  const angles: number[] = [];

  for (const b of blocks) {
    const angle = explicitRotationAngle(b);
    if (angle !== undefined) angles.push(angle);
  }

  if (angles.length === 0) {
    for (const b of blocks) {
      const angle = estimateBaselineAngle(b);
      if (angle !== undefined) angles.push(angle);
    }
  }

  if (angles.length === 0) return 0;
  angles.sort((a, b) => a - b);
  return angles[Math.floor(angles.length / 2)];
}

/**
 * Transforms an OCR line block into de-skewed / upright coordinate space
 * by rotating coordinates around a given center point by -angleRad.
 */
export function deskewBlock(b: OcrLineBlock, angleRad: number, cx: number, cy: number): OcrLineBlock {
  if (Math.abs(angleRad) <= 0.003) return b;
  const cos = Math.cos(-angleRad);
  const sin = Math.sin(-angleRad);

  const bx = b.bbox.x + b.bbox.width / 2;
  const by = b.bbox.y + b.bbox.height / 2;
  const dcx = cx + (bx - cx) * cos - (by - cy) * sin;
  const dcy = cy + (bx - cx) * sin + (by - cy) * cos;

  const deskewedWords: OcrWord[] = (b.words || []).map((w) => {
    if (!w || !w.bbox) return w;
    const wx = w.bbox.x + w.bbox.width / 2;
    const wy = w.bbox.y + w.bbox.height / 2;
    const wdcx = cx + (wx - cx) * cos - (wy - cy) * sin;
    const wdcy = cy + (wx - cx) * sin + (wy - cy) * cos;
    return {
      ...w,
      bbox: {
        ...w.bbox,
        x: wdcx - w.bbox.width / 2,
        y: wdcy - w.bbox.height / 2,
        rotation: 0,
        angle: 0,
        rotationDegrees: 0,
        rotationRadians: 0,
      },
    };
  });

  return {
    ...b,
    angleDegrees: 0,
    bbox: {
      ...b.bbox,
      x: dcx - b.bbox.width / 2,
      y: dcy - b.bbox.height / 2,
      width: b.bbox.width,
      height: b.bbox.height,
      rotation: 0,
      angle: 0,
      rotationDegrees: 0,
      rotationRadians: 0,
    },
    words: deskewedWords,
  };
}

function computeBlocksEnvelope(blocks: OcrLineBlock[]): {
  envMinX: number;
  envMaxX: number;
  envMinY: number;
  envMaxY: number;
  cx: number;
  cy: number;
} {
  let envMinX = Infinity;
  let envMaxX = -Infinity;
  let envMinY = Infinity;
  let envMaxY = -Infinity;

  for (const b of blocks) {
    if (b.bbox.x < envMinX) envMinX = b.bbox.x;
    const right = b.bbox.x + b.bbox.width;
    if (right > envMaxX) envMaxX = right;
    if (b.bbox.y < envMinY) envMinY = b.bbox.y;
    const bottom = b.bbox.y + b.bbox.height;
    if (bottom > envMaxY) envMaxY = bottom;
  }

  return {
    envMinX,
    envMaxX,
    envMinY,
    envMaxY,
    cx: (envMinX + envMaxX) / 2,
    cy: (envMinY + envMaxY) / 2,
  };
}

function isGutterCandidateBlock(b: OcrLineBlock): boolean {
  if (!b?.bbox) return false;
  const { x, y, width, height } = b.bbox;
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    width >= 3 &&
    Number.isFinite(height) &&
    height >= 3 &&
    (b.text || '').trim().length > 0
  );
}

function resolveHorizontalBounds(
  workingBlocks: OcrLineBlock[],
  enclosingBounds?: { minX: number; maxX: number; docWidth: number }
): { minX: number; maxX: number; docWidth: number } {
  if (enclosingBounds && Number.isFinite(enclosingBounds.docWidth) && enclosingBounds.docWidth > 0) {
    return {
      minX: enclosingBounds.minX,
      maxX: enclosingBounds.maxX,
      docWidth: enclosingBounds.docWidth,
    };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  for (const b of workingBlocks) {
    if (b.bbox.x < minX) minX = b.bbox.x;
    const right = b.bbox.x + b.bbox.width;
    if (right > maxX) maxX = right;
  }
  return { minX, maxX, docWidth: maxX - minX };
}

function buildXProjection(
  candidateBlocks: OcrLineBlock[],
  startX: number,
  scale: number,
  projWidth: number
): { xProj: Int32Array; maxProj: number } {
  const xProj = new Int32Array(projWidth);
  for (const b of candidateBlocks) {
    const left = Math.max(0, Math.min(projWidth - 1, Math.floor((b.bbox.x - startX) * scale)));
    const right = Math.max(0, Math.min(projWidth - 1, Math.ceil((b.bbox.x + b.bbox.width - startX) * scale)));
    for (let x = left; x <= right; x++) {
      xProj[x]++;
    }
  }
  let maxProj = 0;
  for (let x = 0; x < projWidth; x++) {
    if (xProj[x] > maxProj) maxProj = xProj[x];
  }
  return { xProj, maxProj };
}

interface ValleyScanParams {
  xProj: Int32Array;
  densityThreshold: number;
  startX: number;
  scale: number;
  minX: number;
  maxX: number;
  marginOffset: number;
  minColGap: number;
  candidateBlocks: OcrLineBlock[];
}

function scanProjectionValleys(params: ValleyScanParams): ColumnGutter[] {
  const { xProj, densityThreshold, startX, scale, minX, maxX, marginOffset, minColGap, candidateBlocks } = params;
  const rawGutters: ColumnGutter[] = [];
  let inValley = false;
  let valleyStart = 0;

  for (let x = 0; x < xProj.length; x++) {
    const isValley = xProj[x] <= densityThreshold;
    if (isValley && !inValley) {
      inValley = true;
      valleyStart = x;
      continue;
    }
    if (isValley || !inValley) continue;
    inValley = false;
    const valleyWidth = (x - valleyStart) / scale;
    const absStart = startX + valleyStart / scale;
    const absEnd = startX + x / scale;
    if (valleyWidth < minColGap || absStart < minX + marginOffset || absEnd > maxX - marginOffset) continue;

    const hasTextLeft = candidateBlocks.some((b) => b.bbox.x + b.bbox.width <= absStart + 4);
    const hasTextRight = candidateBlocks.some((b) => b.bbox.x >= absEnd - 4);
    if (hasTextLeft && hasTextRight) {
      rawGutters.push({
        start: Math.round(absStart),
        end: Math.round(absEnd),
        mid: Math.round((absStart + absEnd) / 2),
        width: Math.round(valleyWidth),
      });
    }
  }
  return rawGutters;
}

function mergeAdjacentGutters(rawGutters: ColumnGutter[]): ColumnGutter[] {
  if (rawGutters.length <= 1) return rawGutters;
  const merged: ColumnGutter[] = [rawGutters[0]];
  for (let i = 1; i < rawGutters.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = rawGutters[i];
    if (curr.start - prev.end <= 6) {
      prev.end = curr.end;
      prev.mid = Math.round((prev.start + prev.end) / 2);
      prev.width = prev.end - prev.start;
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * Detects column gutters (vertical whitespace channels) across the horizontal axis
 * using 1D spatial projection profiles of bounding boxes with skew tolerance.
 */
export function detectColumnGutters(
  blocks: OcrLineBlock[],
  minColGap: number = 15,
  enclosingBounds?: { minX: number; maxX: number; docWidth: number }
): ColumnGutter[] {
  if (!blocks || blocks.length < 2) return [];

  const validBlocks = blocks.filter(isGutterCandidateBlock);
  if (validBlocks.length < 2) return [];

  const dominantAngle = extractDominantRotationRadians(validBlocks);
  const { cx, cy } = computeBlocksEnvelope(validBlocks);
  const workingBlocks =
    Math.abs(dominantAngle) > 0.003 && Math.abs(dominantAngle) <= Math.PI / 4
      ? validBlocks.map((b) => deskewBlock(b, dominantAngle, cx, cy))
      : validBlocks;

  const { minX, maxX, docWidth } = resolveHorizontalBounds(workingBlocks, enclosingBounds);
  if (!Number.isFinite(docWidth) || docWidth <= minColGap * 2) return [];

  // Exclude wide spanning blocks (width >= 72% of total width) so headers do not bridge gutters.
  const candidateBlocks = workingBlocks.filter((b) => b.bbox.width < docWidth * 0.72);
  if (candidateBlocks.length < 2) return [];

  const startX = Math.floor(minX);
  const rawSpan = Math.max(1, Math.ceil(maxX) - startX + 1);
  const scale = rawSpan > 10000 ? 10000 / rawSpan : 1.0;
  const projWidth = Math.max(1, Math.min(10000, Math.round(rawSpan * scale)));
  const { xProj, maxProj } = buildXProjection(candidateBlocks, startX, scale, projWidth);

  const rawGutters = scanProjectionValleys({
    xProj,
    densityThreshold: Math.max(0, Math.floor(maxProj * 0.25)),
    startX,
    scale,
    minX,
    maxX,
    marginOffset: Math.max(5, docWidth * 0.03),
    minColGap,
    candidateBlocks,
  });

  return mergeAdjacentGutters(rawGutters);
}

/**
 * Sorts table blocks into topologically correct reading order:
 * Row-by-row (top-to-bottom), column-by-column (left-to-right),
 * and intra-cell lines (top-to-bottom).
 * Prevents horizontal interleaving of multi-line cells within rows or across columns.
 */
export function sortTableBlocksReadingOrder(blocks: OcrLineBlock[]): OcrLineBlock[] {
  if (!blocks || blocks.length <= 1) return blocks ? [...blocks] : [];

  interface CellAssignedBlock {
    block: OcrLineBlock;
    rowIndex: number;
    colIndex: number;
  }

  const assigned: CellAssignedBlock[] = [];
  const hasExplicitCell = blocks.some((b) => b.bbox.tableCell !== undefined);

  if (hasExplicitCell) {
    for (const b of blocks) {
      const tc = b.bbox.tableCell;
      assigned.push({
        block: b,
        rowIndex: tc ? tc.rowIndex : 0,
        colIndex: tc ? tc.colIndex : 0,
      });
    }
  } else {
    const xClusters: { minX: number; maxX: number; midX: number }[] = [];
    const sortedByX = [...blocks].sort((a, b) => a.bbox.x - b.bbox.x);
    for (const b of sortedByX) {
      const px = b.bbox.x;
      const pw = Math.max(1, b.bbox.width);
      let matched = false;
      for (const xc of xClusters) {
        if (Math.abs(px - xc.minX) <= 18 || (px >= xc.minX - 5 && px <= xc.maxX + 5)) {
          xc.minX = Math.min(xc.minX, px);
          xc.maxX = Math.max(xc.maxX, px + pw);
          xc.midX = (xc.minX + xc.maxX) / 2;
          matched = true;
          break;
        }
      }
      if (!matched) {
        xClusters.push({ minX: px, maxX: px + pw, midX: px + pw / 2 });
      }
    }
    const isRtl = isRtlDocument(blocks);
    xClusters.sort((a, b) => (isRtl ? b.midX - a.midX : a.midX - b.midX));

    const yClusters: { minY: number; maxY: number; midY: number }[] = [];
    const sortedByY = [...blocks].sort((a, b) => a.bbox.y - b.bbox.y);
    for (const b of sortedByY) {
      const py = b.bbox.y;
      const ph = Math.max(1, b.bbox.height);
      let matched = false;
      for (const yc of yClusters) {
        const lineTol = Math.max(4, Math.min(ph, yc.maxY - yc.minY) * 0.6);
        if (Math.abs(py - yc.minY) <= lineTol || (py >= yc.minY - lineTol && py <= yc.maxY + lineTol)) {
          yc.minY = Math.min(yc.minY, py);
          yc.maxY = Math.max(yc.maxY, py + ph);
          yc.midY = (yc.minY + yc.maxY) / 2;
          matched = true;
          break;
        }
      }
      if (!matched) {
        yClusters.push({ minY: py, maxY: py + ph, midY: py + ph / 2 });
      }
    }
    yClusters.sort((a, b) => a.midY - b.midY);

    for (const b of blocks) {
      const px = b.bbox.x + b.bbox.width / 2;
      const py = b.bbox.y + b.bbox.height / 2;

      let bestCol = 0;
      let bestColDist = Infinity;
      for (let ci = 0; ci < xClusters.length; ci++) {
        const dist = Math.abs(px - xClusters[ci].midX);
        if (dist < bestColDist) {
          bestColDist = dist;
          bestCol = ci;
        }
      }

      let bestRow = 0;
      let bestRowDist = Infinity;
      for (let ri = 0; ri < yClusters.length; ri++) {
        const dist = Math.abs(py - yClusters[ri].midY);
        if (dist < bestRowDist) {
          bestRowDist = dist;
          bestRow = ri;
        }
      }

      assigned.push({ block: b, rowIndex: bestRow, colIndex: bestCol });
    }
  }

  assigned.sort((a, b) => {
    if (a.rowIndex !== b.rowIndex) return a.rowIndex - b.rowIndex;
    if (a.colIndex !== b.colIndex) return a.colIndex - b.colIndex;
    return a.block.bbox.y - b.block.bbox.y;
  });

  return assigned.map((a) => a.block);
}

function isFiniteBbox(b: OcrLineBlock): boolean {
  return Boolean(
    b &&
    b.bbox &&
    Number.isFinite(b.bbox.x) &&
    Number.isFinite(b.bbox.y) &&
    Number.isFinite(b.bbox.width) &&
    b.bbox.width >= 0 &&
    Number.isFinite(b.bbox.height) &&
    b.bbox.height >= 0
  );
}

function sortStandardPairs(pairsToSort: BlockPair[], hasSkew: boolean, isRtl: boolean): OcrLineBlock[] {
  if (pairsToSort.length <= 1) return pairsToSort.map((p) => p.original);
  const midY = (pair: BlockPair): number => pair.geo.bbox.y + pair.geo.bbox.height * 0.5;
  const sorted = [...pairsToSort].sort((a, b) => midY(a) - midY(b));
  const clusters: BlockPair[][] = [];
  for (const pair of sorted) {
    let placed = false;
    const pairMid = midY(pair);
    const pairH = rowTolerantHeight(pair.geo, hasSkew);
    for (const cluster of clusters) {
      const rep = cluster[0];
      const repMid = midY(rep);
      const repH = rowTolerantHeight(rep.geo, hasSkew);
      const lineTol = Math.max(3, Math.max(pairH, repH) * 0.45);
      if (Math.abs(pairMid - repMid) <= lineTol) {
        cluster.push(pair);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push([pair]);
  }
  const res: OcrLineBlock[] = [];
  for (const cluster of clusters) {
    cluster.sort((a, b) => (isRtl ? b.geo.bbox.x - a.geo.bbox.x : a.geo.bbox.x - b.geo.bbox.x));
    res.push(...cluster.map((p) => p.original));
  }
  return res;
}

function sortIntraColumnPairs(colPairs: BlockPair[], isVerticalMode: boolean, hasSkew: boolean, isRtl: boolean): OcrLineBlock[] {
  if (colPairs.length <= 1) return colPairs.map((p) => p.original);

  if (isVerticalMode) {
    return [...colPairs]
      .sort((a, b) => {
        const dx = b.geo.bbox.x - a.geo.bbox.x;
        if (Math.abs(dx) > 15) return dx;
        return a.geo.bbox.y - b.geo.bbox.y;
      })
      .map((p) => p.original);
  }

  const tableGroups = new Map<string, BlockPair[]>();
  const nonTablePairs: BlockPair[] = [];
  for (const pair of colPairs) {
    const tId = pair.original.tableId ?? (pair.original.bbox.tableCell !== undefined ? '__default_table__' : undefined);
    if (tId !== undefined) {
      const key = String(tId);
      let list = tableGroups.get(key);
      if (!list) {
        list = [];
        tableGroups.set(key, list);
      }
      list.push(pair);
    } else {
      nonTablePairs.push(pair);
    }
  }

  if (tableGroups.size === 0) return sortStandardPairs(colPairs, hasSkew, isRtl);

  const sections: ColumnSection[] = [];
  for (const tPairs of tableGroups.values()) {
    const tMinY = tPairs.reduce((m, p) => Math.min(m, p.geo.bbox.y), Infinity);
    sections.push({ minY: tMinY, blocks: sortTableBlocksReadingOrder(tPairs.map((p) => p.original)) });
  }

  if (nonTablePairs.length > 0) {
    const sortedNonTable = [...nonTablePairs].sort((a, b) => a.geo.bbox.y - b.geo.bbox.y);
    let currentCluster: BlockPair[] = [sortedNonTable[0]];
    for (let i = 1; i < sortedNonTable.length; i++) {
      const prev = sortedNonTable[i - 1];
      const curr = sortedNonTable[i];
      const gap = curr.geo.bbox.y - (prev.geo.bbox.y + prev.geo.bbox.height);
      const hasInterveningTable = Array.from(tableGroups.values()).some((tPairs) => {
        const tMinY = tPairs.reduce((m, p) => Math.min(m, p.geo.bbox.y), Infinity);
        const tMaxY = tPairs.reduce((m, p) => Math.max(m, p.geo.bbox.y + p.geo.bbox.height), -Infinity);
        return tMinY >= prev.geo.bbox.y && tMaxY <= curr.geo.bbox.y + curr.geo.bbox.height;
      });
      if (hasInterveningTable || gap > 40) {
        sections.push({ minY: currentCluster[0].geo.bbox.y, blocks: sortStandardPairs(currentCluster, hasSkew, isRtl) });
        currentCluster = [curr];
      } else {
        currentCluster.push(curr);
      }
    }
    if (currentCluster.length > 0) {
      sections.push({ minY: currentCluster[0].geo.bbox.y, blocks: sortStandardPairs(currentCluster, hasSkew, isRtl) });
    }
  }

  sections.sort((a, b) => a.minY - b.minY);
  return sections.flatMap((s) => s.blocks);
}

function isSpanningPair(p: BlockPair, gutters: ColumnGutter[], docWidth: number): boolean {
  const left = p.geo.bbox.x;
  const right = p.geo.bbox.x + p.geo.bbox.width;
  for (const g of gutters) {
    if (left < g.start + 4 && right > g.end - 4) return true;
  }
  return p.geo.bbox.width >= docWidth * 0.8;
}

function partitionPairsByColumns(
  pairs: BlockPair[],
  gutters: ColumnGutter[],
  docWidth: number
): { spanningPairs: BlockPair[]; columnPairs: BlockPair[][] } {
  const columnPairs: BlockPair[][] = Array.from({ length: gutters.length + 1 }, () => []);
  const spanningPairs: BlockPair[] = [];

  for (const p of pairs) {
    if (isSpanningPair(p, gutters, docWidth)) {
      spanningPairs.push(p);
      continue;
    }
    const midX = p.geo.bbox.x + p.geo.bbox.width / 2;
    let colIdx = 0;
    for (let i = 0; i < gutters.length; i++) {
      if (midX >= gutters[i].mid) colIdx = i + 1;
      else break;
    }
    columnPairs[colIdx].push(p);
  }
  return { spanningPairs, columnPairs };
}

function classifySpanningPairs(
  spanningPairs: BlockPair[],
  allColPairs: BlockPair[]
): { headerPairs: BlockPair[]; footerPairs: BlockPair[]; middleSpanningPairs: BlockPair[] } {
  const headerPairs: BlockPair[] = [];
  const footerPairs: BlockPair[] = [];
  const middleSpanningPairs: BlockPair[] = [];

  for (const sp of spanningPairs) {
    const linesAbove = allColPairs.filter((c) => c.geo.bbox.y + c.geo.bbox.height < sp.geo.bbox.y + 4).length;
    const linesBelow = allColPairs.filter((c) => c.geo.bbox.y > sp.geo.bbox.y + sp.geo.bbox.height - 4).length;
    if (linesAbove === 0) headerPairs.push(sp);
    else if (linesBelow === 0) footerPairs.push(sp);
    else middleSpanningPairs.push(sp);
  }
  return { headerPairs, footerPairs, middleSpanningPairs };
}

function clusterSpanningBands(middleSpanningPairs: BlockPair[]): SpanningBandPair[] {
  const bands: SpanningBandPair[] = [];
  for (const sp of middleSpanningPairs) {
    const top = sp.geo.bbox.y;
    const bottom = sp.geo.bbox.y + sp.geo.bbox.height;
    if (bands.length === 0) {
      bands.push({ top, bottom, pairs: [sp] });
      continue;
    }
    const lastBand = bands[bands.length - 1];
    const lineTol = Math.max(4, sp.geo.bbox.height * 0.5);
    if (top <= lastBand.bottom + lineTol) {
      lastBand.bottom = Math.max(lastBand.bottom, bottom);
      lastBand.pairs.push(sp);
    } else {
      bands.push({ top, bottom, pairs: [sp] });
    }
  }
  return bands;
}

function appendSlicedColumns(
  result: OcrLineBlock[],
  columnPairs: BlockPair[][],
  middleSpanningPairs: BlockPair[],
  colIndices: number[],
  sortIntra: (items: BlockPair[]) => OcrLineBlock[]
): void {
  const bands = clusterSpanningBands(middleSpanningPairs);
  const columnCount = columnPairs.length;
  const slices: BlockPair[][][] = Array.from({ length: bands.length + 1 }, () =>
    Array.from({ length: columnCount }, () => [])
  );

  for (let c = 0; c < columnCount; c++) {
    for (const p of columnPairs[c]) {
      const midY = p.geo.bbox.y + p.geo.bbox.height / 2;
      let sIdx = bands.length;
      for (let i = 0; i < bands.length; i++) {
        if (midY < bands[i].bottom) {
          sIdx = i;
          break;
        }
      }
      slices[sIdx][c].push(p);
    }
  }

  for (const c of colIndices) result.push(...sortIntra(slices[0][c]));
  for (let i = 0; i < bands.length; i++) {
    result.push(...sortIntra(bands[i].pairs));
    for (const c of colIndices) result.push(...sortIntra(slices[i + 1][c]));
  }
}

function computePairsEnvelope(pairs: BlockPair[], pageWidth?: number): {
  minX: number;
  maxX: number;
  docWidth: number;
  docHeight: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pairs) {
    const { x, y } = p.geo.bbox;
    const width = Math.max(0, p.geo.bbox.width);
    const height = Math.max(0, p.geo.bbox.height);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + width > maxX) maxX = x + width;
    if (y + height > maxY) maxY = y + height;
  }
  let docWidth = Math.max(0, maxX - minX);
  const docHeight = Math.max(0, maxY - minY);
  if (Number.isFinite(pageWidth) && (pageWidth ?? 0) > 0) {
    docWidth = Math.max(docWidth, (pageWidth ?? 0) - minX);
    maxX = Math.max(maxX, minX + docWidth);
  }
  return { minX, maxX, docWidth, docHeight };
}

function medianBlockHeight(pairs: readonly BlockPair[]): number {
  const heights: number[] = [];
  for (const p of pairs) {
    const h = p.geo.bbox.height;
    if (Number.isFinite(h) && h > 0) heights.push(h);
  }
  if (heights.length === 0) return 20;
  heights.sort((a, b) => a - b);
  return heights[heights.length >> 1];
}

function computeXyCutMinColGap(spanWidth: number, medianLineH: number): number {
  return Math.max(
    XY_CUT_MIN_COL_GAP_FLOOR,
    Math.min(
      XY_CUT_MIN_COL_GAP_CAP,
      medianLineH * XY_CUT_MIN_COL_GAP_LINE_FACTOR,
      spanWidth * XY_CUT_MIN_COL_GAP_SPAN_SHARE
    )
  );
}

function isExplicitTablePairs(pairs: readonly BlockPair[]): boolean {
  let tagged = 0;
  for (const pair of pairs) {
    if (pair.original.tableId !== undefined || pair.original.bbox.tableCell !== undefined) tagged++;
  }
  return tagged >= 2 && tagged >= pairs.length * EXPLICIT_TABLE_COVER_SHARE;
}

function isBorderlessTableCovered(regionPairs: readonly BlockPair[], targetPairs: readonly BlockPair[], spanWidth: number): boolean {
  if (targetPairs.length === 0) return false;
  const borderlessTables = detectBorderlessTablesFromLines(regionPairs.map((p) => p.geo), spanWidth);
  if (borderlessTables.length === 0) return false;
  const tablePairSet = new Set<BlockPair>();
  for (const table of borderlessTables) {
    for (const idx of table.lineIndices) {
      if (idx >= 0 && idx < regionPairs.length) tablePairSet.add(regionPairs[idx]);
    }
  }
  let covered = 0;
  for (const pair of targetPairs) {
    if (tablePairSet.has(pair)) covered++;
  }
  return covered >= targetPairs.length * BORDERLESS_TABLE_COVER_SHARE;
}

function isPureWideEdgeBand(
  pairs: readonly BlockPair[],
  minSpanWidth: number,
  edgeY: number,
  edgeTol: number,
  edge: 'bottom' | 'top'
): boolean {
  let wideCount = 0;
  let bandMinY = Infinity;
  let bandMaxY = -Infinity;
  for (const p of pairs) {
    const top = p.geo.bbox.y;
    const bottom = top + p.geo.bbox.height;
    const touchesEdge = edge === 'bottom' ? bottom >= edgeY - edgeTol : top <= edgeY + edgeTol;
    if (!touchesEdge) continue;
    if (p.geo.bbox.width < minSpanWidth) return false;
    wideCount++;
    if (top < bandMinY) bandMinY = top;
    if (bottom > bandMaxY) bandMaxY = bottom;
  }
  if (wideCount === 0) return false;
  // Reject if a narrow column block vertically overlaps the wide edge band (e.g., an inline column line alongside a banner).
  for (const p of pairs) {
    if (p.geo.bbox.width >= minSpanWidth) continue;
    const top = p.geo.bbox.y;
    const bottom = top + p.geo.bbox.height;
    if (bottom > bandMinY && top < bandMaxY) return false;
  }
  return true;
}

function findStructuralYCut(
  regionPairs: readonly BlockPair[],
  minX: number,
  maxX: number,
  spanWidth: number,
  medianLineH: number,
  minColGap: number
): { above: BlockPair[]; below: BlockPair[] } | null {
  if (regionPairs.length < 4 || spanWidth <= minColGap * 2) return null;
  const sorted = [...regionPairs].sort((a, b) => a.geo.bbox.y - b.geo.bbox.y);
  const minYGap = Math.max(12, medianLineH * XY_CUT_Y_GAP_LINE_FACTOR);
  const strongYGap = Math.max(32, medianLineH * XY_CUT_STRONG_Y_GAP_LINE_FACTOR);
  const wideThreshold = spanWidth * XY_CUT_SPANNING_BAND_WIDTH_SHARE;
  const edgeTol = Math.max(4, medianLineH * 0.5);

  let maxBottom = sorted[0].geo.bbox.y + sorted[0].geo.bbox.height;
  let bestSplitIndex = -1;
  let bestGap = -1;
  for (let i = 0; i < sorted.length - 1; i++) {
    const bottom = sorted[i].geo.bbox.y + sorted[i].geo.bbox.height;
    if (bottom > maxBottom) maxBottom = bottom;
    const nextTop = sorted[i + 1].geo.bbox.y;
    const gap = nextTop - maxBottom;
    if (gap < minYGap || gap <= bestGap) continue;
    const above = sorted.slice(0, i + 1);
    const below = sorted.slice(i + 1);
    const aboveEdgeWide = isPureWideEdgeBand(above, wideThreshold, maxBottom, edgeTol, 'bottom');
    const belowEdgeWide = isPureWideEdgeBand(below, wideThreshold, nextTop, edgeTol, 'top');
    if (aboveEdgeWide !== belowEdgeWide) {
      bestGap = gap;
      bestSplitIndex = i + 1;
      continue;
    }
    if (gap >= strongYGap && above.length >= 2 && below.length >= 2) {
      const aboveCols = detectColumnGutters(above.map((p) => p.geo), minColGap, { minX, maxX, docWidth: spanWidth }).length > 0;
      const belowCols = detectColumnGutters(below.map((p) => p.geo), minColGap, { minX, maxX, docWidth: spanWidth }).length > 0;
      if (aboveCols !== belowCols) {
        bestGap = gap;
        bestSplitIndex = i + 1;
      }
    }
  }
  if (bestSplitIndex <= 0) return null;
  return { above: sorted.slice(0, bestSplitIndex), below: sorted.slice(bestSplitIndex) };
}

interface XyCutContext {
  isVerticalMode: boolean;
  isRtl: boolean;
  sortIntra: (items: BlockPair[]) => OcrLineBlock[];
}

function sortRegionXyCut(
  regionPairs: BlockPair[],
  depth: number,
  ctx: XyCutContext,
  rootPageWidth?: number
): OcrLineBlock[] {
  if (regionPairs.length <= 1 || depth >= XY_CUT_MAX_DEPTH) return ctx.sortIntra(regionPairs);
  if (isExplicitTablePairs(regionPairs)) return ctx.sortIntra(regionPairs);

  const { minX, maxX, docWidth: spanWidth, docHeight } = computePairsEnvelope(
    regionPairs,
    depth === 0 ? rootPageWidth : undefined
  );
  if (spanWidth <= 0 || docHeight <= 0) return ctx.sortIntra(regionPairs);

  const medianLineH = medianBlockHeight(regionPairs);
  const minColGap = computeXyCutMinColGap(spanWidth, medianLineH);

  // Split strong structural horizontal bands (e.g., pure wide header/footer band vs multi-column body) before X-projection,
  // unless the region is a borderless table that must stay intact in row-wise reading order.
  const yCut = findStructuralYCut(regionPairs, minX, maxX, spanWidth, medianLineH, minColGap);
  if (yCut && !isBorderlessTableCovered(regionPairs, regionPairs, spanWidth)) {
    return [
      ...sortRegionXyCut(yCut.above, depth + 1, ctx),
      ...sortRegionXyCut(yCut.below, depth + 1, ctx),
    ];
  }

  const gutters = detectColumnGutters(regionPairs.map((p) => p.geo), minColGap, { minX, maxX, docWidth: spanWidth });
  if (gutters.length === 0) return ctx.sortIntra(regionPairs);

  gutters.sort((a, b) => a.start - b.start);
  const { spanningPairs, columnPairs } = partitionPairsByColumns(regionPairs, gutters, spanWidth);
  const allColPairs = columnPairs.flat();
  if (allColPairs.length === 0) return ctx.sortIntra(regionPairs);

  // Explicitly tagged ruled-table cells and borderless tables must read row-wise rather than column-wise.
  if (isExplicitTablePairs(allColPairs) || isBorderlessTableCovered(regionPairs, allColPairs, spanWidth)) {
    return ctx.sortIntra(regionPairs);
  }

  spanningPairs.sort((a, b) => a.geo.bbox.y - b.geo.bbox.y);
  const classified = classifySpanningPairs(spanningPairs, allColPairs);
  const headerPairs = classified.headerPairs;
  const footerPairs = [...classified.footerPairs];
  const middleSpanningPairs: BlockPair[] = [];
  const minSliceWidth = spanWidth * MIDDLE_BAND_SLICE_MIN_WIDTH_SHARE;
  for (const sp of classified.middleSpanningPairs) {
    if (sp.geo.bbox.width >= minSliceWidth) {
      middleSpanningPairs.push(sp);
    } else {
      // Narrow floating inset callout/caption straddling a gutter reads after the wrapping columns instead of slicing them.
      footerPairs.push(sp);
    }
  }

  const columnCount = gutters.length + 1;
  const colIndices = ctx.isVerticalMode || ctx.isRtl
    ? Array.from({ length: columnCount }, (_, i) => columnCount - 1 - i)
    : Array.from({ length: columnCount }, (_, i) => i);
  const sortSub = (items: BlockPair[]): OcrLineBlock[] => sortRegionXyCut(items, depth + 1, ctx);

  const result: OcrLineBlock[] = [...sortSub(headerPairs)];
  if (middleSpanningPairs.length === 0) {
    for (const c of colIndices) result.push(...sortSub(columnPairs[c]));
  } else {
    appendSlicedColumns(result, columnPairs, middleSpanningPairs, colIndices, sortSub);
  }
  result.push(...sortSub(footerPairs));
  return result;
}

/**
 * Sorts OCR line blocks into topologically correct reading order using clean-room bounded recursive XY-cut
 * (up to `XY_CUT_MAX_DEPTH` levels) with em-scaled column gutters while preserving table, RTL, and vertical guards.
 */
export function sortLineBlocksTopological(
  blocks: OcrLineBlock[],
  pageWidth?: number,
  _pageHeight?: number
): OcrLineBlock[] {
  if (!blocks || blocks.length === 0) return [];
  if (blocks.length === 1) return [normalizeRtlBlockWords(blocks[0])];

  const validBlocks = blocks.filter(isFiniteBbox);
  const invalidBlocks = blocks.filter((b) => !isFiniteBbox(b));
  if (validBlocks.length <= 1) return [...validBlocks.map(normalizeRtlBlockWords), ...invalidBlocks];

  const dominantAngle = extractDominantRotationRadians(validBlocks);
  const hasSkew = Math.abs(dominantAngle) > 0.003 && Math.abs(dominantAngle) <= Math.PI / 4;
  const { cx, cy } = computeBlocksEnvelope(validBlocks);
  const pairs: BlockPair[] = validBlocks.map((b) => {
    const normalized = normalizeRtlBlockWords(b);
    return {
      original: normalized,
      geo: hasSkew ? deskewBlock(normalized, dominantAngle, cx, cy) : normalized,
    };
  });

  const verticalCount = validBlocks.filter((b) => b.bbox.height > b.bbox.width * 1.3).length;
  const isRtl = isRtlDocument(validBlocks);
  const isVerticalMode = !isRtl && verticalCount > validBlocks.length * 0.5;
  const ctx: XyCutContext = {
    isVerticalMode,
    isRtl,
    sortIntra: (items: BlockPair[]): OcrLineBlock[] => sortIntraColumnPairs(items, isVerticalMode, hasSkew, isRtl),
  };

  const result = sortRegionXyCut(pairs, 0, ctx, pageWidth);
  if (invalidBlocks.length > 0) result.push(...invalidBlocks);
  return result;
}
