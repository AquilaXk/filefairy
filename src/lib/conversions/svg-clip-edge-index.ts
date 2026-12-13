/**
 * The edges of one clip shape indexed by their extent in y, so that a point or a segment is tested against the edges that share
 * its y and not against every edge of a clip of hundreds (policy 475). A table frame of a PDF is a few hundred edges, and each
 * vertex and each segment of the drawing under it is measured against them.
 *
 * The edges are sorted by their lower y and packed into blocks of FANOUT, with the largest upper y of each block (and of each
 * FANOUT blocks above it) kept beside it: the one-dimensional case of the packed R-tree of `flatbush` (Vladimir Agafonkin, ISC
 * licence; `index.js`, the `_levelBounds` of its bounding boxes), which is built the same way by sorting and packing, and whose
 * query descends the nodes that overlap the box and skips the rest. The structure is followed, no code is copied. An edge with
 * lower y at or below the end of the query and upper y at or above its start overlaps it, so how many there are is known before any
 * is visited: the edges that start at or before the end, less the edges that end before the start (every edge that ends before the
 * start also starts before the end), two binary searches. That count is what the clip work is charged.
 *
 * Only the blocks that hold such an edge are visited, apart from the one block at each level that holds the end of the query, so
 * the work of a query is its edges and the FANOUT edges of each of those blocks, which `queryCost` charges as
 * `OVERHEAD_PER_LEVEL` for each level. A clip shape of at most SMALL_SHAPE_EDGES edges is not indexed: every edge is a candidate, as
 * a walk of the edges costs less than the search.
 */

const FANOUT = 16;
const OVERHEAD_PER_LEVEL = FANOUT;
/** The most edges of a shape that are walked whole: a rectangle of a page, the commonest clip, has 4. */
export const SMALL_SHAPE_EDGES = 32;

/** What the index charges its work to: the clip work of a document. */
export interface WorkCharge {
  charge: (count: number) => void;
}

/** The number of values in a sorted array that are at or below `value`, or below it when `inclusive` is false. */
function rank(sorted: Float64Array, value: number, inclusive: boolean): number {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (inclusive ? sorted[middle] <= value : sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class EdgeIndex {
  readonly count: number;
  /** The edges a query found, as the offsets of their `ax, ay, bx, by` runs; the first `collect` returns are valid until the next call. */
  readonly found: Int32Array;
  private readonly small: boolean;
  private readonly offsets: Int32Array;
  /** Lower and upper y of the edges in the order of their lower y. */
  private readonly lows: Float64Array;
  private readonly highs: Float64Array;
  /** The upper y of the edges alone in order, to count those that end before a query starts. */
  private readonly sortedHighs: Float64Array;
  /** The largest upper y of each block of FANOUT edges, then of each FANOUT blocks, up to one node. */
  private readonly levels: Float64Array[] = [];
  private readonly overhead: number;

  constructor(edges: Float64Array) {
    this.count = edges.length / 4;
    this.small = this.count <= SMALL_SHAPE_EDGES;
    this.found = new Int32Array(this.count);
    const unsorted = Array.from({ length: this.count }, (_, i) => i * 4);
    if (this.small) {
      this.offsets = Int32Array.from(unsorted);
      this.lows = this.highs = this.sortedHighs = new Float64Array(0);
      this.overhead = 0;
      this.found.set(this.offsets);
      return;
    }
    const lowOf = (run: number): number => Math.min(edges[run + 1], edges[run + 3]);
    const highOf = (run: number): number => Math.max(edges[run + 1], edges[run + 3]);
    this.offsets = Int32Array.from(unsorted.sort((a, b) => lowOf(a) - lowOf(b)));
    this.lows = Float64Array.from(this.offsets, lowOf);
    this.highs = Float64Array.from(this.offsets, highOf);
    this.sortedHighs = Float64Array.from(this.highs).sort();
    let width = this.count;
    let source = this.highs;
    do {
      width = Math.ceil(width / FANOUT);
      const level = new Float64Array(width).fill(-Infinity);
      source.forEach((value, i) => {
        level[Math.floor(i / FANOUT)] = Math.max(level[Math.floor(i / FANOUT)], value);
      });
      this.levels.push(level);
      source = level;
    } while (width > 1);
    this.overhead = this.levels.length * OVERHEAD_PER_LEVEL;
  }

  /** What building the index of `count` edges costs, in edge tests: a sort. */
  static buildCost(count: number): number {
    return count <= SMALL_SHAPE_EDGES ? 0 : count * Math.ceil(Math.log2(count + 1));
  }

  /** The edges whose extent in y meets `[from, to]`, as an exact count. */
  private matches(from: number, to: number): number {
    return rank(this.lows, to, true) - rank(this.sortedHighs, from, false);
  }

  /**
   * Charges the work of a query for the edges that meet `[from, to]` in y, and finds them in `found`, returning how many. The
   * edges of a shape of at most SMALL_SHAPE_EDGES are all returned, whatever the query.
   */
  collect(from: number, to: number, work: WorkCharge): number {
    if (this.small) {
      work.charge(this.count);
      return this.count;
    }
    const matched = this.matches(from, to);
    work.charge(matched + this.overhead);
    const end = rank(this.lows, to, true);
    let written = 0;
    const descend = (level: number, node: number): void => {
      const first = node * FANOUT ** (level + 1);
      if (first >= end || this.levels[level][node] < from) return;
      if (level > 0) {
        for (let child = node * FANOUT; child < Math.min((node + 1) * FANOUT, this.levels[level - 1].length); child++) descend(level - 1, child);
        return;
      }
      for (let i = first; i < Math.min(first + FANOUT, end); i++) if (this.highs[i] >= from) this.found[written++] = this.offsets[i];
    };
    descend(this.levels.length - 1, 0);
    return written;
  }
}
