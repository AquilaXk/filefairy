import { PayloadLimitError, UnprocessableCadInputError } from '../../types';
import { decodeBytes, flagOf, numbersOf, textOfString } from './sketch-args';
import { blackColour } from './sketch-colour';
import { cubicTo, ellipsePath, emptySubpath, lineTo, moveTo, rectanglePath, type EllipseKind } from './sketch-geometry';
import { parseSkRecord, SkSyntaxError, type SkRecord, type SkValue } from './sketch-lexer';
import {
  MAX_SKETCH_DEPTH,
  MAX_SKETCH_IMAGE_BYTES,
  MAX_SKETCH_NODES,
  MAX_SKETCH_OBJECTS,
  MAX_SKETCH_PAGES,
  MAX_SKETCH_RECORDS,
  MAX_SKETCH_TEXT_CHARS,
} from './sketch-limits';
import {
  SK_CUBIC,
  SK_LINE,
  type SkDrawing,
  type SkGradientStop,
  type SkGroupNode,
  type SkLayer,
  type SkMatrix,
  type SkNode,
  type SkPage,
  type SkPattern,
  type SkShapeNode,
  type SkStyle,
  type SkSubpath,
} from './sketch-model';
import { HANDLERS, IGNORED_RECORDS } from './sketch-records';
import { readSketchMagic, SketchLines, unwrapSketchBytes } from './sketch-source';

export type CompositeKind = 'group' | 'mask' | 'blend' | 'textpath' | 'compound';

interface Composite {
  kind: CompositeKind;
  children: SkNode[];
}

interface OpenBezier {
  shape: SkShapeNode;
  current: SkSubpath | null;
  /** False once a line of the object failed to read: the whole object is dropped. */
  intact: boolean;
}

/** Nodes a rectangle (four corners, four arcs) and an ellipse (four arcs) take against the node limit. */
const RECTANGLE_NODES = 16;
const ELLIPSE_NODES = 8;
const CUBIC_VALUES = 6;
const POINT_VALUES = 2;
const BEZIER_RECORDS: ReadonlySet<string> = new Set(['bs', 'bc', 'bn', 'bC']);
const BEZIER_START = /^\s*b\s*\(/;
const DEFAULT_GRADIENT_DIRECTION: readonly [number, number] = [0, -1];
const BASE64_EXPANSION = 4 / 3;

export class SketchReader {
  readonly drawing: SkDrawing;
  readonly images = new Map<number, Buffer>();
  private pending: SkStyle = {};
  private readonly namedStyles = new Map<string, SkStyle>();
  private gradient: SkGradientStop[] | null = null;
  private pattern: SkPattern | null = null;
  private stack: Composite[] = [];
  private layer: SkLayer | null = null;
  private page: SkPage | null = null;
  private layout: { width: number; height: number } | null = null;
  private bezier: OpenBezier | null = null;
  private ignoring = false;
  private records = 0;
  private nodes = 0;
  private objects = 0;
  private textChars = 0;
  private imageBytes = 0;

  constructor(
    private readonly lines: SketchLines,
    format: 'sk' | 'sk1'
  ) {
    this.drawing = { format, sized: false, pages: [], masterLayers: [], losses: new Set() };
  }

  // ---- the reading loop ----

  run(): void {
    for (let line = this.lines.next(); line !== null; line = this.lines.next()) this.readLine(line);
    this.closeContainers();
    this.sizePages();
  }

  /** A page opened before the `layout` record takes the layout's size. */
  private sizePages(): void {
    const layout = this.layout;
    if (!layout) return;
    for (const page of this.drawing.pages) {
      if (page.width === 0 || page.height === 0) {
        page.width = layout.width;
        page.height = layout.height;
      }
    }
  }

  private readLine(line: string): void {
    let record: SkRecord | null;
    try {
      record = parseSkRecord(line);
    } catch (error) {
      if (!(error instanceof SkSyntaxError)) throw error;
      this.lineFailed(line);
      return;
    }
    if (record === null) return;
    if (++this.records > MAX_SKETCH_RECORDS) throw new PayloadLimitError(`The drawing holds more than ${MAX_SKETCH_RECORDS} records.`);
    this.dispatch(record);
  }

  private lineFailed(line: string): void {
    this.lose('lines that are not records of the format were skipped');
    if (this.bezier) this.bezier.intact = false;
    else if (BEZIER_START.test(line)) this.bezier = { shape: this.newShape([]), current: null, intact: false };
  }

  private dispatch(record: SkRecord): void {
    const { name, args } = record;
    if (this.bezier && !BEZIER_RECORDS.has(name)) this.finishBezier();
    const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
    if (!handler) {
      if (!IGNORED_RECORDS.has(name)) this.lose('records this reader does not know were skipped');
      return;
    }
    handler(this, args);
  }

  lose(what: string): void {
    this.drawing.losses.add(what);
  }

  // ---- the pending style ----

  setStyle(change: SkStyle): void {
    Object.assign(this.pending, change);
  }

  private takeStyle(): SkStyle {
    const style = this.pending;
    this.pending = {};
    return style;
  }

  freezeStyle(name: string): void {
    this.namedStyles.set(name, this.pending);
    this.pending = {};
  }

  useStyle(name: string): void {
    const named = this.namedStyles.get(name);
    if (named) this.setStyle(named);
    else this.lose('a style name the file never defines was skipped');
  }

  /** The pattern register as a fill or a line; none when it was never set or was emptied. */
  currentPattern(): SkPattern | null {
    return this.pattern;
  }

  setPattern(pattern: SkPattern | null): void {
    this.pattern = pattern;
  }

  setGradient(stops: SkGradientStop[]): void {
    this.gradient = stops;
  }

  /** The gradient the pattern records use; black to white when the file defines none. */
  gradientOrDefault(): readonly SkGradientStop[] {
    if (this.gradient) return this.gradient;
    this.lose('a gradient pattern with no gradient defined was drawn black to white');
    return [
      { pos: 0, colour: blackColour() },
      { pos: 1, colour: { r: 1, g: 1, b: 1, a: 1 } },
    ];
  }

  gradientDirection(dx: number | undefined, dy: number | undefined): readonly [number, number] {
    const x = dx ?? 0;
    const y = dy ?? 0;
    const length = Math.hypot(x, y);
    return length > 0 ? [x / length, y / length] : DEFAULT_GRADIENT_DIRECTION;
  }

  // ---- document structure ----

  setLayout(width: number, height: number): void {
    this.layout = { width, height };
    this.drawing.sized = true;
  }

  get documentLayout(): { width: number; height: number } | null {
    return this.layout;
  }

  startPage(size: { width: number; height: number } | null): void {
    this.closeContainers();
    if (this.drawing.pages.length >= MAX_SKETCH_PAGES) throw new PayloadLimitError(`The drawing holds more than ${MAX_SKETCH_PAGES} pages.`);
    const given = size ?? this.layout;
    if (size) this.drawing.sized = true;
    this.page = { width: given?.width ?? 0, height: given?.height ?? 0, layers: [] };
    this.drawing.pages.push(this.page);
    this.layer = null;
    this.ignoring = false;
  }

  startLayer(args: SkValue[], master: boolean): void {
    this.closeContainers();
    this.ignoring = false;
    const layer: SkLayer = {
      name: typeof args[0] === 'string' ? textOfString(args[0]) : '',
      visible: flagOf(args[1], true),
      printable: flagOf(args[2], true),
      children: [],
    };
    if (master) this.drawing.masterLayers.push(layer);
    else this.ensurePage().layers.push(layer);
    this.layer = layer;
  }

  /** The grid and the guide layer hold no drawing: what follows them is read and not kept. */
  startIgnoredLayer(): void {
    this.closeContainers();
    this.ignoring = true;
  }

  private ensurePage(): SkPage {
    if (!this.page) this.startPage(null);
    return this.page as SkPage;
  }

  private ensureLayer(): SkLayer {
    if (!this.layer) this.startLayer(['Layer'], false);
    return this.layer as SkLayer;
  }

  // ---- composites ----

  openComposite(kind: CompositeKind): void {
    if (this.stack.length >= MAX_SKETCH_DEPTH) throw new PayloadLimitError(`The drawing nests groups deeper than ${MAX_SKETCH_DEPTH} levels.`);
    this.stack.push({ kind, children: [] });
  }

  closeComposite(): void {
    const done = this.stack.pop();
    if (!done || done.children.length === 0) return;
    if (done.kind === 'blend') this.lose('blends are drawn as their control objects, without the steps between them');
    if (done.kind === 'mask' && done.children.length < 2) return;
    const group: SkGroupNode = { kind: 'group', masked: done.kind === 'mask', children: done.children };
    this.place(group);
  }

  private closeContainers(): void {
    this.finishBezier();
    while (this.stack.length > 0) this.closeComposite();
  }

  /** Appends a node to the open composite, else to the layer. */
  place(node: SkNode): void {
    if (this.ignoring) return;
    if (node.kind !== 'group' && ++this.objects > MAX_SKETCH_OBJECTS) throw new PayloadLimitError(`The drawing holds more than ${MAX_SKETCH_OBJECTS} objects.`);
    const target = this.stack.length > 0 ? this.stack[this.stack.length - 1].children : this.ensureLayer().children;
    target.push(node);
  }

  chargeNodes(count: number): void {
    this.nodes += count;
    if (this.nodes > MAX_SKETCH_NODES) throw new PayloadLimitError(`The drawing holds more than ${MAX_SKETCH_NODES} path nodes.`);
  }

  // ---- shapes ----

  private newShape(subpaths: SkSubpath[]): SkShapeNode {
    return { kind: 'shape', subpaths, style: this.takeStyle() };
  }

  addRectangle(m: SkMatrix, radius1: number, radius2: number): void {
    const style = this.takeStyle();
    if (m[0] === 0 && m[1] === 0 && m[2] === 0 && m[3] === 0) return;
    this.chargeNodes(RECTANGLE_NODES);
    this.place({ kind: 'shape', subpaths: [rectanglePath(m, radius1, radius2)], style });
  }

  addEllipse(m: SkMatrix, range: { start: number; end: number; kind: EllipseKind } | null): void {
    const style = this.takeStyle();
    if (m[0] === 0 && m[1] === 0 && m[2] === 0 && m[3] === 0) return;
    this.chargeNodes(ELLIPSE_NODES);
    this.place({ kind: 'shape', subpaths: [ellipsePath(m, range)], style });
  }

  startBezier(): void {
    this.bezier = { shape: this.newShape([]), current: null, intact: true };
  }

  /** A node record: `bs` is a line (or the first node), `bc` a curve; a sub-path that starts with a curve starts at its end point. */
  addNode(args: SkValue[], curve: boolean): void {
    const bezier = this.bezier;
    if (!bezier) return;
    const v = numbersOf(args, curve ? 6 : 2);
    if (!v) {
      bezier.intact = false;
      return;
    }
    this.chargeNodes(1);
    if (!bezier.current) {
      bezier.current = emptySubpath();
      moveTo(bezier.current, curve ? v[4] : v[0], curve ? v[5] : v[1]);
    } else if (curve) cubicTo(bezier.current, v);
    else lineTo(bezier.current, v[0], v[1]);
  }

  endSubpath(close: boolean): void {
    const bezier = this.bezier;
    if (!bezier?.current) return;
    const path = bezier.current;
    bezier.current = null;
    if (close) closeSubpath(path);
    if (path.ops.length >= 2) bezier.shape.subpaths.push(path);
  }

  private finishBezier(): void {
    const bezier = this.bezier;
    if (!bezier) return;
    this.endSubpath(false);
    this.bezier = null;
    if (bezier.intact && bezier.shape.subpaths.length > 0) this.place(bezier.shape);
    else if (!bezier.intact) this.lose('a path with a line that is not a record was dropped');
  }

  // ---- texts and pictures ----

  addText(lines: string[], trafo: SkMatrix, align: { h: number; v: number }, lineGap: number): void {
    const style = this.takeStyle();
    this.textChars += lines.reduce((sum, line) => sum + line.length, 0);
    if (this.textChars > MAX_SKETCH_TEXT_CHARS) throw new PayloadLimitError(`The drawing holds more than ${MAX_SKETCH_TEXT_CHARS} characters of text.`);
    if (lines.every((line) => line === '')) return;
    this.place({ kind: 'text', lines, trafo, halign: align.h, valign: align.v, lineGap, style });
  }

  /** Consumes the style of an object that is not drawn (the text of a text on a path). */
  dropStyle(): void {
    this.takeStyle();
  }

  nextRawLines(count: number): string[] | null {
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const line = this.lines.nextBytes();
      if (line === null) return null;
      out.push(decodeBytes(Buffer.from(line)));
    }
    return out;
  }

  readBitmap(id: number): void {
    const parts: string[] = [];
    let total = 0;
    for (let line = this.lines.next(); line !== null; line = this.lines.next()) {
      if (line.trim() === '-') {
        this.storeBitmap(id, parts.join(''));
        return;
      }
      total += line.length;
      if (total * (1 / BASE64_EXPANSION) > MAX_SKETCH_IMAGE_BYTES) throw new PayloadLimitError(`The pictures of the drawing exceed ${MAX_SKETCH_IMAGE_BYTES} bytes.`);
      parts.push(line.trim());
    }
    this.lose('a picture whose data ends the file without its end line was dropped');
  }

  private storeBitmap(id: number, base64: string): void {
    const bytes = Buffer.from(base64, 'base64');
    this.imageBytes += bytes.length;
    if (this.imageBytes > MAX_SKETCH_IMAGE_BYTES) throw new PayloadLimitError(`The pictures of the drawing exceed ${MAX_SKETCH_IMAGE_BYTES} bytes.`);
    if (bytes.length > 0) this.images.set(id, bytes);
    else this.lose('a picture with no data was skipped');
  }
}

/** Closes a sub-path: a final line that repeats the node before it is dropped; the closing segment is the line back to the start. */
function closeSubpath(path: SkSubpath): void {
  const count = path.ops.length;
  if (count >= 3 && path.ops[count - 1] === SK_LINE) {
    const end = endPointAt(path, count - 1);
    const before = endPointAt(path, count - 2);
    if (end[0] === before[0] && end[1] === before[1]) {
      path.ops.pop();
      path.pts.length -= 2;
    }
  }
  path.closed = true;
}

function endPointAt(path: SkSubpath, index: number): [number, number] {
  let at = 0;
  for (let i = 0; i < index; i++) at += path.ops[i] === SK_CUBIC ? CUBIC_VALUES : POINT_VALUES;
  const size = path.ops[index] === SK_CUBIC ? CUBIC_VALUES : POINT_VALUES;
  return [path.pts[at + size - 2], path.pts[at + size - 1]];
}

/** Reads the drawing in `input`: a Sketch or sK1 file, plain or inside a gzip or bzip2 wrapper. */
export function readSketch(input: Buffer): SkDrawing {
  const lines = new SketchLines(unwrapSketchBytes(input));
  const magic = readSketchMagic(lines);
  const reader = new SketchReader(lines, magic.format);
  reader.run();
  if (reader.drawing.pages.length === 0 && reader.drawing.masterLayers.length === 0) {
    throw new UnprocessableCadInputError('The file holds the Sketch or sK1 header and no drawing: it is truncated or empty.');
  }
  return reader.drawing;
}
