import type { Block, HeadingBlock, ImageBlock, PageShape, ParagraphBlock, Section } from './model';

/**
 * A page of a PDF paints its shapes and pictures in one order: a frame is filled, a photograph is drawn in it, a border is stroked
 * over it. Word and the office suite stack anchored drawings by their stacking height, and the pictures of a page that kept their own
 * height (zero) stood under every shape of it, so a photograph set in a filled frame was covered by the fill. The writer therefore sets
 * the pictures of a page among its shapes, in the paragraph that holds the shapes, where each anchor takes the next height.
 */

type Host = ParagraphBlock | HeadingBlock;

/** A picture set at its place on a page with a paint order, as a flow block. */
const isPlacedPicture = (block: Block): block is ImageBlock & { z: number; position: NonNullable<ImageBlock['position']> } => block.type === 'image' && block.position !== undefined && block.z !== undefined;

/** The paragraph that holds the page's shapes: every shape stands at its place on the page and has a paint order. */
function isShapeHost(block: Block): block is Host {
  if ((block.type !== 'paragraph' && block.type !== 'heading') || block.format?.frame !== undefined) return false;
  const shapes = block.shapes;
  return shapes !== undefined && shapes.length > 0 && shapes.every((shape) => shape.pageRelative === true && shape.z !== undefined);
}

const byPaintOrder = <T extends { z?: number }>(items: readonly T[]): T[] => [...items].sort((a, b) => (a.z ?? 0) - (b.z ?? 0));

/** The sections of one page (`from` up to `to`) with its pictures moved into the paragraph that holds its shapes, written to `changed` by index. */
function settlePage(sections: readonly Section[], from: number, to: number, changed: Map<number, Block[]>): void {
  const pictures: (ImageBlock & { z: number })[] = [];
  let host: { section: number; block: number } | undefined;
  for (let at = from; at < to; at++) {
    sections[at].blocks.forEach((block, index) => {
      if (isPlacedPicture(block)) pictures.push(block);
      else if (host === undefined && isShapeHost(block)) host = { section: at, block: index };
    });
  }
  if (pictures.length === 0 || host === undefined) return;
  const placed = new Set<Block>(pictures);
  for (let at = from; at < to; at++) {
    const blocks = (changed.get(at) ?? sections[at].blocks).filter((block) => !placed.has(block));
    if (host.section === at) {
      const target = blocks.indexOf(sections[at].blocks[host.block]);
      const original = blocks[target] as Host;
      blocks[target] = { ...original, shapes: byPaintOrder(original.shapes as PageShape[]), pictures: byPaintOrder(pictures) };
    }
    changed.set(at, blocks);
  }
}

/** The sections of a document that keeps its pages, with the pictures of each page that has shapes moved into the paragraph that holds them. */
export function setPicturesAmongShapes(sections: readonly Section[]): readonly Section[] {
  const changed = new Map<number, Block[]>();
  let from = 0;
  while (from < sections.length) {
    let to = from + 1;
    while (to < sections.length && sections[to].breakType !== 'nextPage') to++;
    settlePage(sections, from, to, changed);
    from = to;
  }
  return changed.size === 0 ? sections : sections.map((section, index) => (changed.has(index) ? { ...section, blocks: changed.get(index)! } : section));
}
