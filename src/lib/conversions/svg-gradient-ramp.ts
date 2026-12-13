/**
 * The colour ramp of an SVG gradient and its split into steps of equal colour change.
 *
 * A metafile has no gradient record, so a gradient is written as stepped polygons: the shape in the colour of the first step, then the
 * part of it that lies past each later step's edge in that step's colour (the layout of the Draw application's own metafile writer,
 * which starts from the whole shape and paints a smaller area for each step). The steps are chosen by the colour change along the
 * ramp, not by its length, so that a flat part of a ramp costs no step and no step spans more than `LEVELS_PER_STEP` levels of any
 * channel.
 */

/** The ramp: stop offsets in order, the colour channels (0 to 255) and opacity of each stop, and the colour change from the first stop up to each. */
export interface Ramp {
  offsets: readonly number[];
  /** Red, green and blue of each stop, three numbers a stop. */
  channels: readonly number[];
  opacities: readonly number[];
  /** The largest change of any channel along the ramp from its first stop to each stop; a jump at one offset adds its size. */
  cumulative: readonly number[];
}

export interface RampStop {
  offset: number;
  rgb: readonly [number, number, number];
  opacity: number;
}

/**
 * The most that any channel of a step may differ from the gradient at any point of the step, in levels of 255. It is the density of
 * the office suite's gradient writer (a step for every two levels of the largest channel change, `getMaximumDistance() * 127.5` in
 * `basegfx::utils::calculateNumberOfSteps`). Entry 478 records the sweep from 1 to 32 levels on the 32 pages that changed: the pages
 * are drawn alike from 1 to 8 levels and worse from 16, and the bytes of a page that holds nothing but gradients fall in proportion to
 * the levels (23 KB at 2 levels, 12 KB at 4, 6.8 KB at 8, for one Illustrator logo), so a step of 2 keeps the error under what a
 * smooth ramp shows as a band and costs 2 percent more than a step of 1 would.
 */
export const LEVELS_PER_STEP = 2;
/** The most steps a shape is painted in: a ramp of 255 levels in two-level steps is 128, so it only limits a ramp that changes by more in total (several stops). */
export const MAX_STEPS = 256;

const CHANNELS = 3;

/** Builds the ramp of stops that are in the order SVG paints them: an offset below the one before is the one before (SVG 1.1 section 13.2.4), and offsets are within 0 to 1. */
export function buildRamp(stops: readonly RampStop[]): Ramp {
  const offsets: number[] = [];
  const channels: number[] = [];
  const opacities: number[] = [];
  const cumulative: number[] = [];
  stops.forEach((stop, k) => {
    const offset = k === 0 ? Math.min(1, Math.max(0, stop.offset)) : Math.min(1, Math.max(offsets[k - 1], stop.offset));
    offsets.push(offset);
    channels.push(...stop.rgb);
    opacities.push(stop.opacity);
    cumulative.push(k === 0 ? 0 : cumulative[k - 1] + channelChange(channels, k - 1, k));
  });
  return { offsets, channels, opacities, cumulative };
}

function channelChange(channels: readonly number[], a: number, b: number): number {
  let largest = 0;
  for (let c = 0; c < CHANNELS; c++) largest = Math.max(largest, Math.abs(channels[b * CHANNELS + c] - channels[a * CHANNELS + c]));
  return largest;
}

/** The index of the last stop whose offset is at most `t`, or -1 when `t` is before the first. */
function stopAtOrBefore(ramp: Ramp, t: number): number {
  let [low, high] = [-1, ramp.offsets.length - 1];
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (ramp.offsets[middle] <= t) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The colour of the gradient at `t`: the first stop before the ramp, the last after it, and between two stops a linear mix (a stop that repeats the offset of the one before jumps). */
export function colourAt(ramp: Ramp, t: number): [number, number, number] {
  const last = ramp.offsets.length - 1;
  const k = Math.max(0, stopAtOrBefore(ramp, t));
  const [from, to] = [k * CHANNELS, Math.min(k + 1, last) * CHANNELS];
  const span = ramp.offsets[Math.min(k + 1, last)] - ramp.offsets[k];
  const mix = span > 0 && t > ramp.offsets[k] ? Math.min(1, (t - ramp.offsets[k]) / span) : 0;
  return [0, 1, 2].map((c) => ramp.channels[from + c] + mix * (ramp.channels[to + c] - ramp.channels[from + c])) as [number, number, number];
}

/** The colour change from the start of the ramp up to `t`, which is a flat line before the first stop and after the last. */
function changeUpTo(ramp: Ramp, t: number): number {
  const k = stopAtOrBefore(ramp, t);
  if (k < 0) return 0;
  const last = ramp.offsets.length - 1;
  if (k === last) return ramp.cumulative[last];
  const span = ramp.offsets[k + 1] - ramp.offsets[k];
  return ramp.cumulative[k] + (span > 0 ? ((t - ramp.offsets[k]) / span) * (ramp.cumulative[k + 1] - ramp.cumulative[k]) : 0);
}

/** The first offset at which the colour change from the start of the ramp reaches `change`; a jump is at its own offset. */
function offsetOfChange(ramp: Ramp, change: number): number {
  const last = ramp.offsets.length - 1;
  let [low, high] = [0, last];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ramp.cumulative[middle] >= change) high = middle;
    else low = middle + 1;
  }
  if (low === 0) return ramp.offsets[0];
  const [before, span] = [ramp.offsets[low - 1], ramp.offsets[low] - ramp.offsets[low - 1]];
  const rise = ramp.cumulative[low] - ramp.cumulative[low - 1];
  return rise > 0 ? before + ((change - ramp.cumulative[low - 1]) / rise) * span : before;
}

/** The opacity of `ramp` at offset `t`, using pad spread past the first and last stops. */
function opacityAt(ramp: Ramp, t: number): number {
  const last = ramp.offsets.length - 1;
  if (t <= ramp.offsets[0]) return ramp.opacities[0];
  if (t >= ramp.offsets[last]) return ramp.opacities[last];
  const k = stopAtOrBefore(ramp, t);
  if (k < 0) return ramp.opacities[0];
  if (k >= last) return ramp.opacities[last];
  const span = ramp.offsets[k + 1] - ramp.offsets[k];
  const mix = span > 0 && t > ramp.offsets[k] ? Math.min(1, (t - ramp.offsets[k]) / span) : 0;
  return ramp.opacities[k] + mix * (ramp.opacities[k + 1] - ramp.opacities[k]);
}

/** Whether every part of the ramp that the offsets `from` to `to` reach is opaque (a stop that is shadowed by the stop at its own offset is not reached). */
export function isOpaqueOver(ramp: Ramp, from: number, to: number): boolean {
  if (to <= from) return opacityAt(ramp, from) >= 1;
  const last = ramp.offsets.length - 1;
  if (from < ramp.offsets[0] && ramp.opacities[0] < 1) return false;
  if (to > ramp.offsets[last] && ramp.opacities[last] < 1) return false;
  for (let k = 0; k < last; k++) {
    const reached = ramp.offsets[k + 1] > ramp.offsets[k] && ramp.offsets[k + 1] > from && ramp.offsets[k] < to;
    if (reached && (ramp.opacities[k] < 1 || ramp.opacities[k + 1] < 1)) return false;
  }
  return true;
}

/**
 * When a non-opaque ramp over `[from, to]` has only `opacity === 0` outside a single contiguous opaque (`opacity === 1`) stretch
 * (e.g. Poppler's `/Extend [false false]` zero-opacity wings), returns that opaque sub-interval (`from > to` when wholly invisible)
 * together with a clean opaque sub-ramp containing only the opaque stops so invisible jumps never skew colour lookup or step density.
 * Returns null if any reached stop has intermediate opacity (`0 < opacity < 1`) or if opaque bands are disconnected.
 */
export function zeroOpacityOpaqueSpan(ramp: Ramp, from: number, to: number): { from: number; to: number; ramp: Ramp } | null {
  if (to <= from) {
    const op = opacityAt(ramp, from);
    if (op === 0) return { from: 1, to: 0, ramp };
    if (op >= 1) return { from, to, ramp };
    return null;
  }
  const last = ramp.offsets.length - 1;
  let opFrom = Infinity;
  let opTo = -Infinity;
  const include = (a: number, b: number, opA: number, opB: number): boolean => {
    if (b <= a) return true;
    if (opA === 0 && opB === 0) return true;
    if (opA !== 1 || opB !== 1) return false;
    if (opTo >= opFrom && a > opTo) return false;
    opFrom = Math.min(opFrom, a);
    opTo = Math.max(opTo, b);
    return true;
  };
  if (from < ramp.offsets[0] && !include(from, Math.min(to, ramp.offsets[0]), ramp.opacities[0], ramp.opacities[0])) return null;
  for (let k = 0; k < last; k++) {
    const segA = Math.max(from, ramp.offsets[k]);
    const segB = Math.min(to, ramp.offsets[k + 1]);
    if (segB > segA && !include(segA, segB, ramp.opacities[k], ramp.opacities[k + 1])) return null;
  }
  if (to > ramp.offsets[last] && !include(Math.max(from, ramp.offsets[last]), to, ramp.opacities[last], ramp.opacities[last])) return null;
  if (opFrom > opTo) return { from: 1, to: 0, ramp };
  const opaqueStops: RampStop[] = [];
  for (let k = 0; k <= last; k++) {
    if (ramp.opacities[k] !== 1) continue;
    const off = ramp.offsets[k];
    const leftPad = k === 0 && opFrom < off;
    const rightPad = k === last && opTo > off;
    const startsSeg = k < last && ramp.offsets[k + 1] > off && ramp.offsets[k + 1] > opFrom && off < opTo && ramp.opacities[k + 1] === 1;
    const endsSeg = k > 0 && off > ramp.offsets[k - 1] && off > opFrom && ramp.offsets[k - 1] < opTo && ramp.opacities[k - 1] === 1;
    if (leftPad || rightPad || startsSeg || endsSeg) {
      opaqueStops.push({ offset: off, rgb: [ramp.channels[k * CHANNELS], ramp.channels[k * CHANNELS + 1], ramp.channels[k * CHANNELS + 2]], opacity: 1 });
    }
  }
  if (opaqueStops.length === 0) return null;
  return { from: opFrom, to: opTo, ramp: buildRamp(opaqueStops) };
}

/** Maximum subdivisions inserted between two stops when both colour and opacity vary together (quadratic compositing curve). */
const MAX_COMPOSITE_SUBDIVISIONS = 16;
const COMPOSITE_ERROR_LEVELS = 0.5;

/**
 * Composites a ramp with stop opacities over a known uniform opaque `backdrop`, subdividing any stop interval where both
 * colour and opacity change so the resulting opaque piecewise-linear ramp stays within 0.5/255 of exact alpha compositing.
 */
export function compositeRampOver(ramp: Ramp, backdrop: readonly [number, number, number]): Ramp {
  const stops: RampStop[] = [];
  const mixOver = (rgb: readonly [number, number, number], alpha: number): [number, number, number] => [
    alpha * rgb[0] + (1 - alpha) * backdrop[0],
    alpha * rgb[1] + (1 - alpha) * backdrop[1],
    alpha * rgb[2] + (1 - alpha) * backdrop[2],
  ];
  const last = ramp.offsets.length - 1;
  for (let k = 0; k <= last; k++) {
    const c0: [number, number, number] = [ramp.channels[k * CHANNELS], ramp.channels[k * CHANNELS + 1], ramp.channels[k * CHANNELS + 2]];
    const a0 = Math.min(1, Math.max(0, ramp.opacities[k]));
    stops.push({ offset: ramp.offsets[k], rgb: mixOver(c0, a0), opacity: 1 });
    if (k === last || ramp.offsets[k + 1] <= ramp.offsets[k]) continue;
    const c1: [number, number, number] = [ramp.channels[(k + 1) * CHANNELS], ramp.channels[(k + 1) * CHANNELS + 1], ramp.channels[(k + 1) * CHANNELS + 2]];
    const a1 = Math.min(1, Math.max(0, ramp.opacities[k + 1]));
    const maxDeltaC = Math.max(Math.abs(c1[0] - c0[0]), Math.abs(c1[1] - c0[1]), Math.abs(c1[2] - c0[2]));
    const midError = 0.25 * Math.abs(a1 - a0) * maxDeltaC;
    if (midError <= COMPOSITE_ERROR_LEVELS) continue;
    const subs = Math.min(MAX_COMPOSITE_SUBDIVISIONS, Math.ceil(Math.sqrt(midError / COMPOSITE_ERROR_LEVELS)));
    for (let s = 1; s < subs; s++) {
      const u = s / subs;
      const offset = ramp.offsets[k] + u * (ramp.offsets[k + 1] - ramp.offsets[k]);
      const cu: [number, number, number] = [c0[0] + u * (c1[0] - c0[0]), c0[1] + u * (c1[1] - c0[1]), c0[2] + u * (c1[2] - c0[2])];
      const au = a0 + u * (a1 - a0);
      stops.push({ offset, rgb: mixOver(cu, au), opacity: 1 });
    }
  }
  return buildRamp(stops);
}

/** A gradient cut into steps: the offset at which each step starts (the first at the lowest offset painted) and each step's colour. */
export interface Steps {
  starts: number[];
  colours: [number, number, number][];
}

/**
 * The steps that paint the ramp between the offsets `from` and `to` (`from` below `to`) in at most `maxSteps`. The colour change
 * of that stretch is cut into equal parts of at most `LEVELS_PER_STEP` levels, each step takes the colour at the middle of its
 * offsets, and a step that comes out in the same 8-bit colour as the one before is joined to it.
 */
export function stepsBetween(ramp: Ramp, from: number, to: number, maxSteps: number): Steps {
  const [low, high] = [changeUpTo(ramp, from), changeUpTo(ramp, to)];
  const count = Math.min(Math.max(1, maxSteps), Math.max(1, Math.ceil((high - low) / LEVELS_PER_STEP)));
  const starts = [from];
  for (let k = 1; k < count; k++) {
    const start = Math.min(to, Math.max(from, offsetOfChange(ramp, low + ((high - low) * k) / count)));
    if (start > starts[starts.length - 1]) starts.push(start);
  }
  const colours: [number, number, number][] = [];
  const joined: number[] = [];
  starts.forEach((start, k) => {
    const rgb = colourAt(ramp, (start + (starts[k + 1] ?? to)) / 2).map(Math.round) as [number, number, number];
    const before = colours[colours.length - 1];
    if (before && before.every((channel, c) => channel === rgb[c])) return;
    joined.push(start);
    colours.push(rgb);
  });
  return { starts: joined, colours };
}
