import { describe, expect, it } from 'vitest';
import { EdgeIndex, SMALL_SHAPE_EDGES } from '../src/lib/conversions/svg-clip-edge-index';

/**
 * The index of the edges of a clip shape by their extent in y (policy 475): a query finds exactly the edges that meet a band of y
 * and charges what it visits to the clip work.
 */

/** A seeded generator, so a failure names the same edges each run. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** `count` edges as `ax, ay, bx, by` runs: some short, some as long as the page, some horizontal, y on a coarse grid so that ends coincide. */
function edgesOf(count: number, next: () => number): Float64Array {
  const edges = new Float64Array(count * 4);
  for (let i = 0; i < count; i++) {
    const y = Math.floor(next() * 100);
    const reach = next() < 0.1 ? Math.floor(next() * 100) : Math.floor(next() * 4);
    edges.set([next() * 200, y, next() * 200, next() < 0.15 ? y : Math.min(100, y + reach)], i * 4);
  }
  return edges;
}

const meets = (edges: Float64Array, run: number, from: number, to: number): boolean => Math.min(edges[run + 1], edges[run + 3]) <= to && Math.max(edges[run + 1], edges[run + 3]) >= from;

function charged(index: EdgeIndex, from: number, to: number): { found: number[]; work: number } {
  let work = 0;
  const count = index.collect(from, to, { charge: (n) => (work += n) });
  return { found: Array.from(index.found.subarray(0, count)).sort((a, b) => a - b), work };
}

describe('the index of the edges of a clip shape by their extent in y', () => {
  it('finds the edges that meet a band exactly as a walk of all of them does, for shapes of every size', () => {
    const next = random(7);
    for (const count of [1, SMALL_SHAPE_EDGES, SMALL_SHAPE_EDGES + 1, 100, 257, 1024]) {
      const edges = edgesOf(count, next);
      const index = new EdgeIndex(edges);
      for (let k = 0; k < 200; k++) {
        const from = Math.floor(next() * 110) - 5 + (k % 2) * 0.5;
        const to = from + (k % 3 === 0 ? 0 : next() * 30);
        const { found } = charged(index, from, to);
        const expected = Array.from({ length: count }, (_, i) => i * 4).filter((run) => meets(edges, run, from, to));
        if (count <= SMALL_SHAPE_EDGES) expect(found, `${count} edges are all candidates`).toHaveLength(count);
        else expect(found, `${count} edges, y ${from} to ${to}`).toEqual(expected);
      }
    }
  });

  it('counts an edge that touches the band at an end, a horizontal edge at its y, and an infinite band as all', () => {
    const edges = new Float64Array(40 * 4);
    for (let i = 0; i < 40; i++) edges.set([0, i, 10, i], i * 4);
    const index = new EdgeIndex(edges);
    expect(charged(index, 5, 5).found).toEqual([20]);
    expect(charged(index, 5, 7).found).toEqual([20, 24, 28]);
    expect(charged(index, 5.5, 5.9).found).toEqual([]);
    expect(charged(index, -Infinity, Infinity).found).toHaveLength(40);
  });

  it('charges the edges it finds and a fixed amount for the levels it descends, before any are tested', () => {
    const next = random(11);
    const edges = edgesOf(1000, next);
    const index = new EdgeIndex(edges);
    const { found, work } = charged(index, 40, 41);
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThan(1000);
    // Three levels of 16 for a thousand edges.
    expect(work).toBe(found.length + 3 * 16);
    expect(charged(index, 1000, 1001)).toEqual({ found: [], work: 3 * 16 });
  });

  it('charges every edge of a small shape for each query, as a walk of them costs', () => {
    const index = new EdgeIndex(edgesOf(SMALL_SHAPE_EDGES, random(3)));
    expect(charged(index, 0, 1).work).toBe(SMALL_SHAPE_EDGES);
    expect(EdgeIndex.buildCost(SMALL_SHAPE_EDGES)).toBe(0);
    expect(EdgeIndex.buildCost(1024)).toBe(1024 * 11);
  });

  it('holds a shape whose edges all span one band as every edge, which is what a clip of teeth costs', () => {
    const edges = new Float64Array(500 * 4);
    for (let i = 0; i < 500; i++) edges.set([i, i % 2 === 0 ? 20 : 80, i + 1, i % 2 === 0 ? 80 : 20], i * 4);
    const { found, work } = charged(new EdgeIndex(edges), 50, 50);
    expect(found).toHaveLength(500);
    expect(work).toBeGreaterThanOrEqual(500);
  });
});
