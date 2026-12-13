import { readSketch } from './sketch-reader';
import { sketchDrawingToMetafileSvgs, sketchDrawingToSvg, type SketchMetafileSvgs, type SketchSvgOptions } from './sketch-svg';

export { readSketch } from './sketch-reader';

export type { SketchMetafileSvgs, SketchSvgOptions } from './sketch-svg';

/** The SVG of a Sketch (.sk) or sK1 (.sk1) drawing; refuses a file that is no drawing with a typed 422 or 413. */
export async function sketchToSvg(bytes: Buffer, options: SketchSvgOptions = {}): Promise<string> {
  return sketchDrawingToSvg(readSketch(bytes), options);
}

/** Metafile-ready SVG views of a Sketch (.sk) or sK1 (.sk1) drawing with conical gradients rasterized as smooth pictures. */
export async function sketchToMetafileSvgs(bytes: Buffer): Promise<SketchMetafileSvgs> {
  return sketchDrawingToMetafileSvgs(readSketch(bytes));
}
