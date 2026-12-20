import type { PdfContentRule, PdfContentShape } from '../pdf-text-types';

/**
 * The ruling lines a page shows. A page frame is often drawn first, with lines that run the length of the page, and the boxes of
 * the page are painted over it in an opaque fill: the lines stay in the content stream and never reach the eye. A grid made of them
 * would cut the text of a column at a line nobody sees. A line is cut where a rectangle painted after it, with a solid opaque fill,
 * lies over the whole width of the stroke; the parts it leaves are the lines.
 */

/** Pairs of a rule and a covering rectangle a page may compare; a page with more keeps its lines as drawn. */
const MAX_COMPARISONS = 4_000_000;
/** Pieces shorter than this (points) are not kept. */
const MIN_PIECE_PT = 0.01;

function isOpaqueRect(shape: PdfContentShape): boolean {
  return shape.kind === 'rect' && shape.fill !== undefined && shape.z !== undefined && shape.alpha === undefined && shape.gradient === undefined && shape.pattern === undefined;
}

const runsAlongX = (rule: PdfContentRule): boolean => rule.y1 - rule.y0 <= rule.x1 - rule.x0;

interface AxisCoverIndex {
  /** Sorted ascending by `across0` (`y0` for horizontal rules, `x0` for vertical rules). */
  across0: Float64Array;
  across1: Float64Array;
  along0: Float64Array;
  along1: Float64Array;
  z: Float64Array;
  prefixMaxAcross1: Float64Array;
}

function buildCoverIndex(covers: readonly PdfContentShape[], alongX: boolean): AxisCoverIndex {
  const n = covers.length;
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  if (alongX) {
    order.sort((a, b) => covers[a].y0 - covers[b].y0);
  } else {
    order.sort((a, b) => covers[a].x0 - covers[b].x0);
  }
  const across0 = new Float64Array(n);
  const across1 = new Float64Array(n);
  const along0 = new Float64Array(n);
  const along1 = new Float64Array(n);
  const z = new Float64Array(n);
  const prefixMaxAcross1 = new Float64Array(n);
  let runningMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const c = covers[order[i]];
    const ac0 = alongX ? c.y0 : c.x0;
    const ac1 = alongX ? c.y1 : c.x1;
    across0[i] = ac0;
    across1[i] = ac1;
    along0[i] = alongX ? c.x0 : c.y0;
    along1[i] = alongX ? c.x1 : c.y1;
    z[i] = c.z as number;
    if (ac1 > runningMax) runningMax = ac1;
    prefixMaxAcross1[i] = runningMax;
  }
  return { across0, across1, along0, along1, z, prefixMaxAcross1 };
}

function upperBoundLe(arr: Float64Array, limit: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The rule's stretches that `covers` leave open, as `[from, to]` pairs along the rule's axis; null when no cover touches it. */
function openStretchesIndexed(rule: PdfContentRule, alongX: boolean, idx: AxisCoverIndex): [number, number][] | null {
  const from = alongX ? rule.x0 : rule.y0;
  const to = alongX ? rule.x1 : rule.y1;
  const at = alongX ? (rule.y0 + rule.y1) / 2 : (rule.x0 + rule.x1) / 2;
  const half = rule.thickness / 2;
  const minAcross = at - half;
  const maxAcross = at + half;
  const ruleZ = rule.z as number;
  const end = upperBoundLe(idx.across0, minAcross);
  const hidden: [number, number][] = [];
  for (let i = end - 1; i >= 0; i--) {
    if (idx.prefixMaxAcross1[i] < maxAcross) break;
    if (idx.z[i] <= ruleZ) continue;
    if (idx.across1[i] < maxAcross) continue;
    const a0 = idx.along0[i];
    const a1 = idx.along1[i];
    if (a1 <= from || a0 >= to) continue;
    hidden.push([a0 > from ? a0 : from, a1 < to ? a1 : to]);
  }
  if (hidden.length === 0) return null;
  hidden.sort((a, b) => a[0] - b[0]);
  const open: [number, number][] = [];
  let cursor = from;
  for (const [start, endPos] of hidden) {
    if (start - cursor > MIN_PIECE_PT) open.push([cursor, start]);
    if (endPos > cursor) cursor = endPos;
  }
  if (to - cursor > MIN_PIECE_PT) open.push([cursor, to]);
  return open;
}

function piece(rule: PdfContentRule, alongX: boolean, from: number, to: number): PdfContentRule {
  return alongX ? { ...rule, x0: from, x1: to } : { ...rule, y0: from, y1: to };
}

/** The rules of a page without the stretches that a later opaque rectangle paints over; the same array when nothing is covered (and so when the page has no shapes). */
export function visibleRules(rules: PdfContentRule[], shapes: readonly PdfContentShape[] | undefined): PdfContentRule[] {
  const covers = (shapes ?? []).filter(isOpaqueRect);
  if (covers.length === 0 || rules.length * covers.length > MAX_COMPARISONS) return rules;
  let horizIndex: AxisCoverIndex | null = null;
  let vertIndex: AxisCoverIndex | null = null;
  const shown: PdfContentRule[] = [];
  let cut = false;
  for (const rule of rules) {
    if (rule.z === undefined) {
      shown.push(rule);
      continue;
    }
    const alongX = runsAlongX(rule);
    const idx = alongX
      ? (horizIndex ??= buildCoverIndex(covers, true))
      : (vertIndex ??= buildCoverIndex(covers, false));
    const open = openStretchesIndexed(rule, alongX, idx);
    if (open === null) {
      shown.push(rule);
      continue;
    }
    cut = true;
    for (const [from, to] of open) shown.push(piece(rule, alongX, from, to));
  }
  return cut ? shown : rules;
}
