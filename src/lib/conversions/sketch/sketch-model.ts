/** The drawing a Sketch or sK1 file holds, in the file's own space: points, y up, the origin at the lower left of the page. */

/** A colour as the file gives it, each channel 0 to 1 (CMYK and spot colours are already in RGB), with its opacity. */
export interface SkColour {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface SkGradientStop {
  /** Position 0 to 1. */
  pos: number;
  colour: SkColour;
}

export type SkPattern =
  | { kind: 'solid'; colour: SkColour }
  | { kind: 'linear'; stops: readonly SkGradientStop[]; dx: number; dy: number; border: number }
  | { kind: 'radial'; stops: readonly SkGradientStop[]; cx: number; cy: number; border: number }
  | { kind: 'conical'; stops: readonly SkGradientStop[]; cx: number; cy: number; dx: number; dy: number }
  | { kind: 'hatch'; foreground: SkColour; background: SkColour; dx: number; dy: number; spacing: number; width: number }
  | { kind: 'tile' };

/** An arrow head: a path in a space where +x points away from the line, and whether it is a closed (filled) outline. */
export interface SkArrow {
  /** Each node is (x, y) or (x1, y1, x2, y2, x, y). */
  nodes: readonly (readonly number[])[];
  closed: boolean;
}

/** The attributes that style records set; an absent one takes the default of the original programs. */
export interface SkStyle {
  /** `null` is no fill; absent is the default, which is no fill too. */
  fill?: SkPattern | null;
  /** `null` is no stroke; absent is the default, a solid black line. */
  line?: SkPattern | null;
  lineWidth?: number;
  cap?: number;
  join?: number;
  dashes?: readonly number[];
  arrowStart?: SkArrow | null;
  arrowEnd?: SkArrow | null;
  fontFamily?: string;
  fontFace?: string;
  fontSize?: number;
}

/** Operation codes of a sub-path: the first is always a move. */
export const SK_MOVE = 0;
export const SK_LINE = 1;
export const SK_CUBIC = 2;

/** A run of connected segments. `pts` holds 2 numbers for a move or a line and 6 for a cubic (two controls, then the end point). */
export interface SkSubpath {
  ops: number[];
  pts: number[];
  closed: boolean;
}

/** (a, b, c, d, e, f): x' = a x + c y + e, y' = b x + d y + f. */
export type SkMatrix = readonly [number, number, number, number, number, number];

export interface SkShapeNode {
  kind: 'shape';
  subpaths: SkSubpath[];
  style: SkStyle;
}

export interface SkTextNode {
  kind: 'text';
  lines: string[];
  trafo: SkMatrix;
  /** 0 left, 1 centre, 2 right. */
  halign: number;
  /** 0 baseline, 1 centre, 2 top, 3 bottom. */
  valign: number;
  lineGap: number;
  style: SkStyle;
}

export interface SkImageNode {
  kind: 'image';
  trafo: SkMatrix;
  /** The picture's bytes, a PNG, a JPEG or a PNM. */
  bytes: Buffer;
}

export interface SkGroupNode {
  kind: 'group';
  /** True for a mask group: the first child is the clip and is not drawn. */
  masked: boolean;
  children: SkNode[];
}

export type SkNode = SkShapeNode | SkTextNode | SkImageNode | SkGroupNode;

export interface SkLayer {
  name: string;
  visible: boolean;
  printable: boolean;
  children: SkNode[];
}

export interface SkPage {
  width: number;
  height: number;
  layers: SkLayer[];
}

export interface SkDrawing {
  format: 'sk' | 'sk1';
  /** True when a `layout` or a `page` record gave the page size; else the page is the extent of the drawing. */
  sized: boolean;
  pages: SkPage[];
  /** Layers that appear on every page (sK1). */
  masterLayers: SkLayer[];
  /** What the file holds that the output leaves out. */
  losses: Set<string>;
}
