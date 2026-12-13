import { MAX_SKETCH_FILL_PIECES } from './sketch-limits';
import { SK_CUBIC, SK_MOVE, type SkSubpath } from './sketch-model';

/** Where a page of the drawing sits on the sheet: its lower left corner in the file's space, and its upper left corner on the sheet. */
export interface Placement {
  originX: number;
  originY: number;
  offsetX: number;
  offsetY: number;
  height: number;
}

const DECIMALS = 1000;

export function num(value: number): string {
  return String(Math.round(value * DECIMALS) / DECIMALS);
}

/** What every part of one SVG shares: the definitions, the ids and the placement of the page being drawn. */
export class SvgSheet {
  readonly defs: string[] = [];
  placement: Placement = { originX: 0, originY: 0, offsetX: 0, offsetY: 0, height: 0 };
  private counter = 0;
  private pieces = 0;

  /** @param geometryOnly true for a target that writes outlines and no paint (DXF): fills are solid and opaque, and pictures are left out. */
  constructor(readonly geometryOnly = false) {}

  /** The opacity a colour is drawn with: its own, or full for a target that holds no paint. */
  alphaOf(colour: { a: number }): number {
    return this.geometryOnly ? 1 : colour.a;
  }

  /** Takes `count` wedges or hatch lines from the drawing's budget; false when they do not fit (the fill is then drawn as one colour). */
  chargePieces(count: number): boolean {
    if (this.pieces + count > MAX_SKETCH_FILL_PIECES) return false;
    this.pieces += count;
    return true;
  }

  nextId(prefix: string): string {
    return `${prefix}${++this.counter}`;
  }

  px(x: number): number {
    return x - this.placement.originX + this.placement.offsetX;
  }

  py(y: number): number {
    return this.placement.offsetY + this.placement.height - (y - this.placement.originY);
  }

  point(x: number, y: number): string {
    return `${num(this.px(x))} ${num(this.py(y))}`;
  }

  /** The `d` attribute of sub-paths: the file's y-up points mapped onto the sheet. */
  pathData(subpaths: readonly SkSubpath[]): string {
    const parts: string[] = [];
    for (const path of subpaths) {
      let at = 0;
      for (const op of path.ops) {
        if (op === SK_MOVE) {
          parts.push(`M${this.point(path.pts[at], path.pts[at + 1])}`);
          at += 2;
        } else if (op === SK_CUBIC) {
          parts.push(`C${this.point(path.pts[at], path.pts[at + 1])} ${this.point(path.pts[at + 2], path.pts[at + 3])} ${this.point(path.pts[at + 4], path.pts[at + 5])}`);
          at += 6;
        } else {
          parts.push(`L${this.point(path.pts[at], path.pts[at + 1])}`);
          at += 2;
        }
      }
      if (path.closed) parts.push('Z');
    }
    return parts.join('');
  }
}
