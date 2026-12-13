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

/** The rule's stretches that `covers` leave open, as `[from, to]` pairs along the rule's axis; null when no cover touches it. */
function openStretches(rule: PdfContentRule, covers: readonly PdfContentShape[]): [number, number][] | null {
  const alongX = runsAlongX(rule);
  const from = alongX ? rule.x0 : rule.y0;
  const to = alongX ? rule.x1 : rule.y1;
  const at = alongX ? (rule.y0 + rule.y1) / 2 : (rule.x0 + rule.x1) / 2;
  const half = rule.thickness / 2;
  const hidden: [number, number][] = [];
  for (const cover of covers) {
    if ((cover.z as number) <= (rule.z as number)) continue;
    const across = alongX ? [cover.y0, cover.y1] : [cover.x0, cover.x1];
    const along = alongX ? [cover.x0, cover.x1] : [cover.y0, cover.y1];
    if (across[0] > at - half || across[1] < at + half || along[1] <= from || along[0] >= to) continue;
    hidden.push([Math.max(from, along[0]), Math.min(to, along[1])]);
  }
  if (hidden.length === 0) return null;
  hidden.sort((a, b) => a[0] - b[0]);
  const open: [number, number][] = [];
  let cursor = from;
  for (const [start, end] of hidden) {
    if (start - cursor > MIN_PIECE_PT) open.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (to - cursor > MIN_PIECE_PT) open.push([cursor, to]);
  return open;
}

function piece(rule: PdfContentRule, from: number, to: number): PdfContentRule {
  return runsAlongX(rule) ? { ...rule, x0: from, x1: to } : { ...rule, y0: from, y1: to };
}

/** The rules of a page without the stretches that a later opaque rectangle paints over; the same array when nothing is covered (and so when the page has no shapes). */
export function visibleRules(rules: PdfContentRule[], shapes: readonly PdfContentShape[] | undefined): PdfContentRule[] {
  const covers = (shapes ?? []).filter(isOpaqueRect);
  if (covers.length === 0 || rules.length * covers.length > MAX_COMPARISONS) return rules;
  const shown: PdfContentRule[] = [];
  let cut = false;
  for (const rule of rules) {
    const open = rule.z === undefined ? null : openStretches(rule, covers);
    if (open === null) {
      shown.push(rule);
      continue;
    }
    cut = true;
    for (const [from, to] of open) shown.push(piece(rule, from, to));
  }
  return cut ? shown : rules;
}
