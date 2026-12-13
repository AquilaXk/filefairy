import type { ImageSource } from './pdf-text-images';
import type { PdfContentImage } from './pdf-text-types';

/**
 * Stencil tiles that lie side by side are one picture. A producer that fills an area with a pattern (the hatching of a section,
 * the dots of a screen) paints one small stencil again and again, each at its own place under its own clip: `govdocs1-002145` places
 * the 16 by 16 pixel tile of its hatching 560 times on one page, `govdocs1-002167` 225 times. Every placement is a picture in the
 * output, and the office suite's open and print time grows with the pictures of a page (entry 520 of `docs/policy-decisions.md`),
 * so the tiles of one run are drawn into one stencil of their own and written as one picture.
 *
 * Tiles are of one run when they have the same mask, fill colour, opacity, size and orientation, lie on one lattice of that size
 * (the tile's own width and height are its pitch) and touch each other, and when nothing else is painted over the place of one of
 * them between the first tile of the run and that tile. The picture is placed at the first tile's place in the paint order.
 */

/** A shape, rule or picture of the page as the paint order sees it: its box and its place in that order. */
export interface PaintBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  order: number;
  /** For a picture: its place in the page's list of pictures. */
  image?: number;
}

/** A tile of a group: the placement it stands for and its cell of the lattice, counted from the group's top-left cell. */
export interface TileCell {
  index: number;
  col: number;
  row: number;
}

/** One picture that replaces several stencil placements. */
export interface TileGroup {
  /** The placements it replaces, in paint order. */
  tiles: TileCell[];
  /** The picture, without a file: its box and pixel size are those of the lattice it covers, its `z` that of the first tile. */
  image: PdfContentImage;
  /** The mask and fill of the tiles, which are all one. */
  source: ImageSource;
  cols: number;
  rows: number;
  /** Pixel size of one tile. */
  tilePixelWidth: number;
  tilePixelHeight: number;
}

/** Stencil placements of a page that the scanner collects and the planner looks at; the plain pictures of a page have a limit of their own. */
export const MAX_STENCIL_PLACEMENTS = 4_096;
/** Pixels of the picture of a group; a larger lattice is left as the placements it is made of. */
export const MAX_TILE_GROUP_PIXELS = 16_777_216;
/** A group's lattice has at most this many cells for each tile it holds, so a diagonal or a ring does not become a mostly empty picture. */
const MAX_CELLS_PER_TILE = 8;
/** How far from its cell (a share of the tile's size) a tile may lie to be of the lattice. */
const LATTICE_TOLERANCE = 0.05;
/** Two sizes (points) that differ by less than this are one size. */
const SIZE_STEP = 0.01;
/** The eight cells around a cell. */
const NEIGHBOURS = [-1, 0, 1].flatMap((dc) => [-1, 0, 1].map((dr) => [dc, dr] as const)).filter(([dc, dr]) => dc !== 0 || dr !== 0);
/** A cell's key is its row times this plus its column; columns and rows stay well inside it. */
const CELL_STRIDE = 1 << 20;

interface Tile {
  index: number;
  order: number;
  col: number;
  row: number;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const orderOf = (image: PdfContentImage, index: number): number => image.z ?? index;
const boxOf = (image: PdfContentImage): Box => ({ x0: image.x, y0: image.y, x1: image.x + image.width, y1: image.y + image.height });
const overlaps = (a: Box, b: Box): boolean => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const cellKey = (col: number, row: number): number => row * CELL_STRIDE + col;

/** What two placements must share to be of one run: the mask, the colour and opacity, the sizes in pixels and points, and how the page shows the mask. Null for a placement that is no tile. */
function groupKey(image: PdfContentImage, source: ImageSource, masks: Map<object, number>): string | null {
  const { stencil } = source;
  if (stencil === undefined || source.square !== true || image.shadow !== undefined || image.width <= 0 || image.height <= 0) return null;
  let mask: string;
  if (source.objId !== undefined) {
    mask = source.objId;
  } else {
    const inline = (source.inline as { data?: unknown } | null | undefined)?.data ?? source.inline;
    if (typeof inline !== 'object' || inline === null) return null;
    if (!masks.has(inline)) masks.set(inline, masks.size);
    mask = `inline${masks.get(inline)}`;
  }
  const size = (points: number): number => Math.round(points / SIZE_STEP);
  return `${mask}/${stencil.rgb}/${stencil.alpha}/${image.pixelWidth}x${image.pixelHeight}/${size(image.width)}x${size(image.height)}/${image.flipH ? 1 : 0}${image.flipV ? 1 : 0}`;
}

/** The tiles of one lattice: the first tile of the lattice, which gives its origin and its pitch, and the tiles of its cells. */
interface Lattice {
  reference: PdfContentImage;
  tiles: Tile[];
}

/**
 * Sorts the tiles of one key into lattices: a tile is of the first lattice whose cells it lies on (within a few per cent of the tile's size), or starts
 * a lattice of its own, since each area of a pattern starts at its own corner. Null when one place is painted twice at less than full opacity.
 */
function latticesOf(indices: number[], images: PdfContentImage[], alpha: number): Lattice[] | null {
  const lattices: (Lattice & { seen: Set<number> })[] = [];
  for (const index of indices) {
    const image = images[index];
    let placed = false;
    for (const lattice of lattices) {
      const { reference } = lattice;
      const col = Math.round((image.x - reference.x) / reference.width);
      const row = Math.round((image.y - reference.y) / reference.height);
      const off = Math.abs(image.x - reference.x - col * reference.width) > LATTICE_TOLERANCE * reference.width || Math.abs(image.y - reference.y - row * reference.height) > LATTICE_TOLERANCE * reference.height;
      if (off || Math.abs(col) >= CELL_STRIDE / 2 || Math.abs(row) >= CELL_STRIDE / 2) continue;
      if (lattice.seen.has(cellKey(col, row)) && alpha < 1) return null;
      lattice.seen.add(cellKey(col, row));
      lattice.tiles.push({ index, order: orderOf(image, index), col, row });
      placed = true;
      break;
    }
    if (!placed) lattices.push({ reference: image, seen: new Set([cellKey(0, 0)]), tiles: [{ index, order: orderOf(image, index), col: 0, row: 0 }] });
  }
  return lattices;
}

/** The tiles that touch each other (corners count), each set in paint order. */
function connected(tiles: Tile[]): Tile[][] {
  const byCell = new Map<number, Tile[]>();
  for (const tile of tiles) {
    const key = cellKey(tile.col, tile.row);
    const here = byCell.get(key);
    if (here) here.push(tile);
    else byCell.set(key, [tile]);
  }
  const parts: Tile[][] = [];
  for (const [start, first] of byCell) {
    if (!byCell.has(start)) continue;
    byCell.delete(start);
    const part: Tile[] = [];
    const queue = [first];
    for (let at = 0; at < queue.length; at++) {
      part.push(...queue[at]);
      for (const [dc, dr] of NEIGHBOURS) {
        const next = cellKey(queue[at][0].col + dc, queue[at][0].row + dr);
        const found = byCell.get(next);
        if (found === undefined) continue;
        byCell.delete(next);
        queue.push(found);
      }
    }
    parts.push(part.sort((a, b) => a.order - b.order));
  }
  return parts;
}

/**
 * Cuts a run of tiles (in paint order) where something else is painted over a tile after the run's first one: the picture stands at the
 * first tile's place, so a tile that came after a shape, a rule or another picture that overlaps it cannot be in it. `foreign` is sorted by order.
 */
function untouchedRuns(run: Tile[], images: PdfContentImage[], foreign: readonly PaintBox[]): Tile[][] {
  if (run.length < 2) return [run];
  const first = run[0].order;
  const last = run[run.length - 1].order;
  const boxes = run.map((tile) => boxOf(images[tile.index]));
  const union: Box = { ...boxes[0] };
  for (let i = 1; i < boxes.length; i++) {
    const box = boxes[i];
    union.x0 = Math.min(union.x0, box.x0);
    union.y0 = Math.min(union.y0, box.y0);
    union.x1 = Math.max(union.x1, box.x1);
    union.y1 = Math.max(union.y1, box.y1);
  }
  for (const paint of foreign) {
    if (paint.order <= first) continue;
    if (paint.order >= last) break;
    if (!overlaps(paint, union) || !run.some((tile, at) => tile.order > paint.order && overlaps(paint, boxes[at]))) continue;
    const cut = run.findIndex((tile) => tile.order > paint.order);
    return [...untouchedRuns(run.slice(0, cut), images, foreign), ...untouchedRuns(run.slice(cut), images, foreign)];
  }
  return [run];
}

/** The picture of a run on the lattice whose cell (0, 0) is the box of `reference`, or null when its lattice is too large or too empty. */
function groupOf(run: Tile[], reference: PdfContentImage, source: ImageSource, first: PdfContentImage): TileGroup | null {
  const minCol = Math.min(...run.map((tile) => tile.col));
  const minRow = Math.min(...run.map((tile) => tile.row));
  const cols = Math.max(...run.map((tile) => tile.col)) - minCol + 1;
  const rows = Math.max(...run.map((tile) => tile.row)) - minRow + 1;
  const pixelWidth = cols * reference.pixelWidth;
  const pixelHeight = rows * reference.pixelHeight;
  if (cols * rows > MAX_CELLS_PER_TILE * run.length || pixelWidth * pixelHeight > MAX_TILE_GROUP_PIXELS) return null;
  return {
    tiles: run.map((tile) => ({ index: tile.index, col: tile.col - minCol, row: tile.row - minRow })),
    image: {
      x: reference.x + minCol * reference.width,
      y: reference.y + minRow * reference.height,
      width: cols * reference.width,
      height: rows * reference.height,
      pixelWidth,
      pixelHeight,
      ...(first.z === undefined ? {} : { z: first.z }),
    },
    source,
    cols,
    rows,
    tilePixelWidth: reference.pixelWidth,
    tilePixelHeight: reference.pixelHeight,
  };
}

/**
 * The runs of stencil tiles of a page that one picture can replace. `images` and `sources` are the page's placements in paint order and
 * `paints` its shapes and rules; a placement with no `z` is ordered by its place in the list.
 */
export function planStencilTiles(images: PdfContentImage[], sources: ImageSource[], paints: readonly PaintBox[]): TileGroup[] {
  const masks = new Map<object, number>();
  const byKey = new Map<string, number[]>();
  for (const [index, image] of images.entries()) {
    const key = groupKey(image, sources[index], masks);
    if (key === null) continue;
    const same = byKey.get(key);
    if (same) same.push(index);
    else byKey.set(key, [index]);
  }
  const candidates = [...byKey.values()].filter((indices) => indices.length >= 2);
  if (candidates.length === 0) return [];
  const everything = [...paints, ...images.map((image, index): PaintBox => ({ ...boxOf(image), order: orderOf(image, index), image: index }))].sort((a, b) => a.order - b.order);
  const groups: TileGroup[] = [];
  for (const indices of candidates) {
    const source = sources[indices[0]];
    const lattices = latticesOf(indices, images, source.stencil?.alpha ?? 1);
    if (lattices === null) continue;
    // The tiles of a key never cover each other for this purpose: they are the run, or on cells that do not touch it.
    const own = new Set(indices);
    const foreign = everything.filter((paint) => paint.image === undefined || !own.has(paint.image));
    for (const { reference, tiles } of lattices) {
      for (const part of connected(tiles)) {
        for (const run of untouchedRuns(part, images, foreign)) {
          const group = run.length < 2 ? null : groupOf(run, reference, source, images[run[0].index]);
          if (group !== null) groups.push(group);
        }
      }
    }
  }
  return groups;
}

/**
 * The packed bits of a group's picture, MSB first and 1 where the page stays open (the layout `encodePdfStencilPng` takes), from the
 * packed bits of one tile as pdf.js decodes them. Each tile is drawn as the page shows it (flipped as its placement is, cut at the
 * pixel nearest its clip), and a cell that was painted more than once has ink where any of the tiles has.
 */
export function drawTiles(group: TileGroup, tileBits: Uint8Array, images: readonly PdfContentImage[]): Uint8Array {
  const { tilePixelWidth: pw, tilePixelHeight: ph, cols, rows } = group;
  const rowBytes = Math.ceil((cols * pw) / 8);
  const out = new Uint8Array(rowBytes * rows * ph).fill(0xff);
  const tileRowBytes = Math.ceil(pw / 8);
  const { flipH, flipV } = images[group.tiles[0].index];
  // A mask that holds fewer bytes than its rows need is open where it stops, as the PNG of a single stencil has it.
  const painted = (x: number, y: number): boolean => {
    const at = y * tileRowBytes + (x >> 3);
    return at < tileBits.length && ((tileBits[at] >> (7 - (x & 7))) & 1) === 0;
  };
  const ink = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) ink[y * pw + x] = painted(flipH ? pw - 1 - x : x, flipV ? ph - 1 - y : y) ? 1 : 0;
  for (const tile of group.tiles) {
    const crop = images[tile.index].crop;
    const x0 = Math.min(pw, Math.round((crop?.left ?? 0) * pw));
    const x1 = Math.max(x0, pw - Math.round((crop?.right ?? 0) * pw));
    const y0 = Math.min(ph, Math.round((crop?.top ?? 0) * ph));
    const y1 = Math.max(y0, ph - Math.round((crop?.bottom ?? 0) * ph));
    for (let y = y0; y < y1; y++) {
      const rowStart = (tile.row * ph + y) * rowBytes;
      for (let x = x0; x < x1; x++) {
        if (ink[y * pw + x] === 0) continue;
        const px = tile.col * pw + x;
        out[rowStart + (px >> 3)] &= ~(0x80 >> (px & 7));
      }
    }
  }
  return out;
}
