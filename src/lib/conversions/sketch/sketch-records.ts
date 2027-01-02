import { arrowOf, isNumber, matrixOf, numbersOf, stopsOf, textOfString } from './sketch-args';
import { blackColour, parseSkColour } from './sketch-colour';
import type { EllipseKind } from './sketch-geometry';
import type { SkValue } from './sketch-lexer';
import { MAX_SKETCH_PAGE_SIDE } from './sketch-limits';
import type { SkMatrix, SkPattern, SkStyle } from './sketch-model';
import { paperSize } from './sketch-paper';
import type { CompositeKind, SketchReader } from './sketch-reader';

type Handler = (reader: SketchReader, args: SkValue[]) => void;

const MAX_LINE_COUNT = 100_000;
const MAX_ARC_KIND = 2;
const MAX_CAP = 3;
const MAX_JOIN = 2;
const MAX_VALIGN = 3;
const MAX_HALIGN = 2;
const FIRST_RECTANGLE_RADIUS = 6;
const FIRST_ARC_ANGLE = 6;
const ARC_KIND_ARGUMENT = 8;
const SK1_TEXT_LINE_GAP = 6;
const CENTRE_DEFAULT = 0.5;
const MAX_BORDER = 0.99;
const IDENTITY_SCALE = 1;
const DEFAULT_CAP = 1;
const LANDSCAPE = 1;

/** Records that carry nothing a drawing needs (editor state, guides, blend steps) and are read without a warning. */
export const IGNORED_RECORDS: ReadonlySet<string> = new Set(['document', 'guess_cont', 'ft', 'Bi', 'blendinter', 'endblendinter', 'guide']);

function isEmptyArgument(args: readonly SkValue[]): boolean {
  return args.length === 0 || (Array.isArray(args[0]) && args[0].length === 0);
}

function paint(key: 'fill' | 'line'): Handler {
  return (reader, args) => {
    let pattern: SkPattern | null;
    if (isEmptyArgument(args)) {
      pattern = reader.currentPattern();
    } else {
      const colour = parseSkColour(args[0]);
      if (!colour) reader.lose('a colour the format does not define was drawn black');
      pattern = { kind: 'solid', colour: colour ?? blackColour() };
    }
    reader.setStyle(key === 'fill' ? { fill: pattern } : { line: pattern });
  };
}

function setStyleTo(change: SkStyle): Handler {
  return (reader) => reader.setStyle(change);
}

function numberStyle(apply: (value: number) => SkStyle | null): Handler {
  return (reader, args) => {
    const change = isNumber(args[0]) ? apply(args[0]) : null;
    if (change) reader.setStyle(change);
  };
}

const lineWidth = numberStyle((width) => (width >= 0 && Number.isFinite(width) ? { lineWidth: width } : null));
const lineCap = numberStyle((cap) => ({ cap: cap >= 1 && cap <= MAX_CAP ? Math.trunc(cap) : DEFAULT_CAP }));
const lineJoin = numberStyle((join) => ({ join: join >= 0 && join <= MAX_JOIN ? Math.trunc(join) : 0 }));
const fontSize = numberStyle((size) => (size > 0 ? { fontSize: size } : null));

function dashes(reader: SketchReader, args: SkValue[]): void {
  const list = args[0];
  if (!Array.isArray(list)) return;
  const lengths = list.filter(isNumber).filter((length) => length >= 0);
  reader.setStyle({ dashes: lengths.length === list.length && lengths.some((length) => length > 0) ? lengths : [] });
}

function arrow(key: 'arrowStart' | 'arrowEnd'): Handler {
  return (reader, args) => {
    const value = arrowOf(args[0]);
    reader.setStyle(key === 'arrowStart' ? { arrowStart: value } : { arrowEnd: value });
  };
}

function font(reader: SketchReader, args: SkValue[]): void {
  if (typeof args[0] !== 'string') return;
  reader.setStyle({ fontFamily: textOfString(args[0]), fontFace: typeof args[1] === 'string' ? textOfString(args[1]) : undefined });
}

function namedStyle(reader: SketchReader, args: SkValue[], apply: (name: string) => void): void {
  if (typeof args[0] === 'string') apply(textOfString(args[0]));
}

// ---- patterns ----

function gradientList(reader: SketchReader, args: SkValue[]): void {
  const stops = stopsOf(args[0]);
  if (stops) reader.setGradient(stops);
  else reader.lose('a gradient with fewer than two stops was skipped');
}

function fraction(value: SkValue | undefined, fallback: number): number {
  return isNumber(value) ? value : fallback;
}

function border(value: SkValue | undefined): number {
  return Math.min(MAX_BORDER, Math.max(0, fraction(value, 0)));
}

function linearPattern(reader: SketchReader, args: SkValue[]): void {
  const [dx, dy] = reader.gradientDirection(fraction(args[0], 0), fraction(args[1], -1));
  reader.setPattern({ kind: 'linear', stops: reader.gradientOrDefault(), dx, dy, border: border(args[2]) });
}

function radialPattern(reader: SketchReader, args: SkValue[]): void {
  const cx = fraction(args[0], CENTRE_DEFAULT);
  const cy = fraction(args[1], CENTRE_DEFAULT);
  reader.setPattern({ kind: 'radial', stops: reader.gradientOrDefault(), cx, cy, border: border(args[2]) });
}

function conicalPattern(reader: SketchReader, args: SkValue[]): void {
  const [dx, dy] = reader.gradientDirection(fraction(args[2], 1), fraction(args[3], 0));
  reader.setPattern({ kind: 'conical', stops: reader.gradientOrDefault(), cx: fraction(args[0], CENTRE_DEFAULT), cy: fraction(args[1], CENTRE_DEFAULT), dx, dy });
}

function hatchPattern(reader: SketchReader, args: SkValue[]): void {
  const foreground = parseSkColour(args[0]);
  const background = parseSkColour(args[1]);
  const v = numbersOf(args.slice(2), 4);
  if (!foreground || !background || !v) {
    reader.lose('a hatch pattern that does not read was skipped');
    return;
  }
  const [dx, dy] = reader.gradientDirection(v[0], v[1]);
  reader.setPattern({ kind: 'hatch', foreground, background, dx, dy, spacing: v[2], width: v[3] });
}

function tilePattern(reader: SketchReader, args: SkValue[]): void {
  if (isNumber(args[0]) && reader.images.has(args[0])) {
    reader.setPattern({ kind: 'tile' });
    reader.lose('a picture tile fill is drawn as no fill');
  }
}

// ---- document structure ----

function pageSizeOf(args: readonly SkValue[]): { width: number; height: number } | null {
  const tuple = args.find((arg): arg is number[] => Array.isArray(arg) && arg.length === 2 && arg.every(isNumber));
  const name = args.find((arg): arg is string => typeof arg === 'string' && arg !== '');
  if (!tuple && name === undefined) return null;
  let [width, height] = tuple ?? paperSize(name as string);
  const orientation = args[args.length - 1];
  if (orientation === LANDSCAPE && width < height) [width, height] = [height, width];
  const sane = (side: number): boolean => side > 0 && side <= MAX_SKETCH_PAGE_SIDE;
  return sane(width) && sane(height) ? { width, height } : null;
}

function layout(reader: SketchReader, args: SkValue[]): void {
  const size = pageSizeOf(args);
  if (size) reader.setLayout(size.width, size.height);
  else reader.lose('a page size that does not read was skipped');
}

/** `page(name, format, (w, h), orientation)`: the first argument is the page's own name, so it is not read as a format. */
function page(reader: SketchReader, args: SkValue[]): void {
  reader.startPage(pageSizeOf(args.slice(1)));
}

// ---- objects ----

function matrix6Of(args: readonly SkValue[]): SkMatrix | null {
  const m = numbersOf(args, 6);
  return m ? [m[0], m[1], m[2], m[3], m[4], m[5]] : null;
}

function rectangle(reader: SketchReader, args: SkValue[]): void {
  const m = matrix6Of(args);
  if (!m) {
    reader.dropStyle();
    return;
  }
  const radius1 = fraction(args[FIRST_RECTANGLE_RADIUS], 0);
  const radius2 = fraction(args[FIRST_RECTANGLE_RADIUS + 1], 0);
  reader.addRectangle(m, radius1, radius2);
}

function ellipse(reader: SketchReader, args: SkValue[]): void {
  const m = matrix6Of(args);
  if (!m) {
    reader.dropStyle();
    return;
  }
  const start = args[FIRST_ARC_ANGLE];
  const end = args[FIRST_ARC_ANGLE + 1];
  const kindValue = args[ARC_KIND_ARGUMENT];
  const kind = (isNumber(kindValue) && kindValue >= 0 && kindValue <= MAX_ARC_KIND ? Math.trunc(kindValue) : MAX_ARC_KIND) as EllipseKind;
  const range = isNumber(start) && isNumber(end) ? { start, end, kind } : null;
  reader.addEllipse(m, range);
}

function textAlignments(args: readonly SkValue[]): { h: number; v: number } {
  const h = isNumber(args[2]) ? args[2] : 0;
  const v = isNumber(args[3]) ? args[3] : 0;
  return { h: h >= 0 && h <= MAX_HALIGN ? Math.trunc(h) : 0, v: v >= 0 && v <= MAX_VALIGN ? Math.trunc(v) : 0 };
}

/** `txt(n, trafo, ...)` reads n raw lines after the record; the older `txt('string', trafo, ...)` carries the text itself. */
function text(reader: SketchReader, args: SkValue[]): void {
  const trafo = matrixOf(args[1]);
  const first = args[0];
  let lines: string[] | null = null;
  if (typeof first === 'string') lines = textOfString(first).split(/\r\n|\n|\r/);
  else if (isNumber(first) && first >= 0 && first <= MAX_LINE_COUNT) lines = first === 0 ? [] : reader.nextRawLines(Math.trunc(first));
  if (lines === null) reader.lose('a text that ends the file was dropped');
  if (lines === null || !trafo) {
    reader.dropStyle();
    return;
  }
  const lineGap = fraction(args[SK1_TEXT_LINE_GAP], IDENTITY_SCALE);
  reader.addText(lines, trafo, textAlignments(args), lineGap > 0 ? lineGap : IDENTITY_SCALE);
}

function image(reader: SketchReader, args: SkValue[]): void {
  const trafo = matrixOf(args[0]);
  const bytes = isNumber(args[1]) ? reader.images.get(args[1]) : undefined;
  if (!trafo || !bytes) {
    reader.lose('a picture the file does not define was skipped');
    return;
  }
  reader.place({ kind: 'image', trafo, bytes });
}

function bitmap(reader: SketchReader, args: SkValue[]): void {
  if (!isNumber(args[0])) return;
  if (typeof args[1] === 'string') {
    reader.lose('pictures kept in files beside the drawing are not read');
    return;
  }
  reader.readBitmap(args[0]);
}

function open(kind: CompositeKind): Handler {
  return (reader) => reader.openComposite(kind);
}

function textOnPath(reader: SketchReader): void {
  reader.dropStyle();
  reader.lose('text on a path is not drawn');
}

export const HANDLERS: Readonly<Record<string, Handler>> = {
  layout,
  page,
  layer: (reader, args) => reader.startLayer(args, false),
  masterlayer: (reader, args) => reader.startLayer(args, true),
  guidelayer: (reader) => reader.startIgnoredLayer(),
  grid: (reader) => reader.startIgnoredLayer(),
  fp: paint('fill'),
  fe: setStyleTo({ fill: null }),
  lp: paint('line'),
  le: setStyleTo({ line: null }),
  lw: lineWidth,
  lc: lineCap,
  lj: lineJoin,
  ld: dashes,
  la1: arrow('arrowStart'),
  la2: arrow('arrowEnd'),
  Fn: font,
  Fs: fontSize,
  dstyle: (reader, args) => namedStyle(reader, args, (name) => reader.freezeStyle(name)),
  style: (reader, args) => namedStyle(reader, args, (name) => reader.useStyle(name)),
  use_style: (reader, args) => namedStyle(reader, args, (name) => reader.useStyle(name)),
  gl: gradientList,
  pe: (reader) => reader.setPattern(null),
  ps: (reader, args) => reader.setPattern({ kind: 'solid', colour: parseSkColour(args[0]) ?? blackColour() }),
  pgl: linearPattern,
  pgr: radialPattern,
  pgc: conicalPattern,
  phs: hatchPattern,
  pit: tilePattern,
  r: rectangle,
  e: ellipse,
  b: (reader) => reader.startBezier(),
  bs: (reader, args) => reader.addNode(args, false),
  bc: (reader, args) => reader.addNode(args, true),
  bn: (reader) => reader.endSubpath(false),
  bC: (reader) => reader.endSubpath(true),
  G: open('group'),
  G_: (reader) => reader.closeComposite(),
  M: open('mask'),
  M_: (reader) => reader.closeComposite(),
  B: open('blend'),
  B_: (reader) => reader.closeComposite(),
  PT: open('textpath'),
  PT_: (reader) => reader.closeComposite(),
  PC: open('compound'),
  PC_: (reader) => reader.closeComposite(),
  pt: textOnPath,
  txt: text,
  im: image,
  bm: bitmap,
  eps: (reader) => reader.lose('references to EPS files are not drawn'),
};
