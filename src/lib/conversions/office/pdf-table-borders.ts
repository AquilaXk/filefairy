import type { PdfContentRule } from '../pdf-text-types';

/**
 * The page's rules, looked up by the row or column they lie on, for the borders of a ruled table: a cell edge is written as a border only where
 * a rule lies along it, and a grid line found by clustering is moved to where those rules really are, so the borders of the slide are the
 * page's rules and not a frame drawn round every cell.
 */

/** A rule lies on an edge when its position is this close (points) to the edge. */
const EDGE_SLACK_PT = 1.5;
/** The share of an edge the rules on it must cover for the edge to exist (the rule pieces of a row may stop at a cell's corner). */
const EDGE_COVERAGE = 0.9;
/** A grid line found by clustering is moved to where the rules on it are, when they are no further than this (points). */
const SNAP_REACH_PT = 2;

/** A stretch along a line, and the position of the line. */
type Interval = readonly [from: number, to: number, at: number];

/** The axis rules of a page, by the row or column they lie on. */
export class RuleIndex {
  private readonly horizontal = new Map<number, Interval[]>();
  private readonly vertical = new Map<number, Interval[]>();

  constructor(rules: readonly PdfContentRule[]) {
    for (const rule of rules) {
      const isHorizontal = rule.x1 - rule.x0 >= rule.y1 - rule.y0;
      const at = isHorizontal ? (rule.y0 + rule.y1) / 2 : (rule.x0 + rule.x1) / 2;
      const interval: Interval = isHorizontal ? [rule.x0, rule.x1, at] : [rule.y0, rule.y1, at];
      const side = isHorizontal ? this.horizontal : this.vertical;
      const known = side.get(Math.round(at));
      if (known) known.push(interval);
      else side.set(Math.round(at), [interval]);
    }
  }

  /** The rules on the line at `at` (a horizontal line at y, a vertical one at x) within `reach` of it. */
  private near(horizontal: boolean, at: number, reach: number): Interval[] {
    const side = horizontal ? this.horizontal : this.vertical;
    const found: Interval[] = [];
    for (let key = Math.floor(at - reach); key <= Math.ceil(at + reach); key++) {
      for (const interval of side.get(key) ?? []) if (Math.abs(interval[2] - at) <= reach) found.push(interval);
    }
    return found;
  }

  /** Whether rules along the line at `at` cover the stretch from `from` to `to`. */
  covers(horizontal: boolean, at: number, from: number, to: number): boolean {
    const found = this.near(horizontal, at, EDGE_SLACK_PT).sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let reach = from;
    for (const [start, end] of found) {
      const clippedStart = Math.max(start, reach);
      const clippedEnd = Math.min(end, to);
      if (clippedEnd > clippedStart) {
        covered += clippedEnd - clippedStart;
        reach = clippedEnd;
      }
    }
    return covered >= EDGE_COVERAGE * (to - from);
  }

  /** Where the rules along a grid line really are: the mean position of those within reach of `at` that run over the stretch, weighted by their length; `at` when none does. */
  snap(horizontal: boolean, at: number, from: number, to: number): number {
    let weight = 0;
    let sum = 0;
    for (const [start, end, position] of this.near(horizontal, at, SNAP_REACH_PT)) {
      const length = Math.min(end, to) - Math.max(start, from);
      if (length <= 0) continue;
      weight += length;
      sum += length * position;
    }
    return weight === 0 ? at : sum / weight;
  }
}

/** The four edges of a cell: which of them have a rule. */
export interface CellEdges {
  left: boolean;
  right: boolean;
  top: boolean;
  bottom: boolean;
}

export function cellEdgesOf(index: RuleIndex, box: { x0: number; y0: number; x1: number; y1: number }): CellEdges {
  return {
    left: index.covers(false, box.x0, box.y0, box.y1),
    right: index.covers(false, box.x1, box.y0, box.y1),
    top: index.covers(true, box.y0, box.x0, box.x1),
    bottom: index.covers(true, box.y1, box.x0, box.x1),
  };
}
