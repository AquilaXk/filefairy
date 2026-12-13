import { reportConversionWarning } from './conversion-warnings';
import { entityInk, figureCommands, fitWhipText, geometryCommands, gouraudParts, measureHelveticaWidthPt, onPage, sheetPage, type PathCommand, type Rgb, type SheetPage } from './cad-dwf-paths';
import type { NormalizedEntity, NormalizedSheet, Point2D } from './vendor/ezdwf/normalized';

/**
 * A sheet of a DWF file as an ASCII DXF (AutoCAD 2000 layout) in the units of the sheet: LINE, LWPOLYLINE, CIRCLE, ARC, ELLIPSE, TEXT, POINT and SOLID
 * entities with the colour of each as a true colour and the nearest index, on the layers the file names (entry 524 of docs/policy-decisions.md). A
 * curve of another kind (a Bezier, an XPS path) is written as a polyline of its flattened points; a picture has no place in the DXF and is left out
 * with a warning. The text is plain ASCII: a character outside it is written as `\U+XXXX`.
 */

const CURVE_STEPS = 12;
const ORTHOGONAL_TOLERANCE = 1e-6;
const LAYER_ILLEGAL = /[<>/\\":;?*|=`]/g;
const MAX_LAYER_NAME = 255;
const DEFAULT_LAYER = '0';
/** The `$INSUNITS` code of the units of a sheet: 1 inch, 4 millimetre, 5 centimetre. */
const INSUNITS: Readonly<Record<string, number>> = { in: 1, inch: 1, inches: 1, mm: 4, millimeters: 4, millimetres: 4, cm: 5 };
/** The lineweights of DXF in hundredths of a millimetre. */
const LINEWEIGHTS = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const POINT_TO_HUNDREDTH_MM = 2540 / 72;

function code(group: number, value: string | number): string {
  return `${group}\n${value}\n`;
}

function real(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const text = value.toFixed(6);
  return text.replace(/0+$/, '').replace(/\.$/, '') || '0';
}

function asciiText(text: string): string {
  let out = '';
  for (const char of text.replace(/[\r\n]+/g, ' ')) {
    const point = char.codePointAt(0) as number;
    if (point < 0x20 || point === 0x7f) out += ' ';
    else if (point < 0x7f) out += char;
    else if (point <= 0xffff) out += `\\U+${point.toString(16).toUpperCase().padStart(4, '0')}`;
    else {
      const high = 0xd800 + ((point - 0x10000) >> 10);
      const low = 0xdc00 + ((point - 0x10000) & 0x3ff);
      out += `\\U+${high.toString(16).toUpperCase()}\\U+${low.toString(16).toUpperCase()}`;
    }
  }
  return out;
}

function layerName(entity: NormalizedEntity): string {
  const raw = entity.style.layerName ?? (entity.style.layerNumber === null ? DEFAULT_LAYER : `Layer ${entity.style.layerNumber}`);
  const clean = raw.replace(LAYER_ILLEGAL, '_').replace(/[^\x20-\x7e]/g, (char) => `_${char.codePointAt(0)?.toString(16)}`).trim();
  return (clean === '' ? DEFAULT_LAYER : clean).slice(0, MAX_LAYER_NAME);
}

let aciTable: Rgb[] | null = null;

/**
 * The AutoCAD colours by index, to a hue step of 15 degrees and ten tones each: close to the real palette, which this is only used to pick the index
 * that goes beside the exact true colour of an entity.
 */
function aci(): Rgb[] {
  if (aciTable !== null) return aciTable;
  const named: Rgb[] = [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255], [0, 0, 0], [128, 128, 128], [192, 192, 192]];
  const hsv = (hue: number, saturation: number, value: number): Rgb => {
    const chroma = value * saturation;
    const section = hue / 60;
    const x = chroma * (1 - Math.abs((section % 2) - 1));
    const base = [[chroma, x, 0], [x, chroma, 0], [0, chroma, x], [0, x, chroma], [x, 0, chroma], [chroma, 0, x]][Math.min(5, Math.floor(section))];
    const m = value - chroma;
    return [Math.round((base[0] + m) * 255), Math.round((base[1] + m) * 255), Math.round((base[2] + m) * 255)];
  };
  const table: Rgb[] = [...named];
  for (let hue = 0; hue < 24; hue += 1) {
    for (const [saturation, value] of [[1, 1], [0.5, 1], [1, 0.65], [0.5, 0.65], [1, 0.5], [0.5, 0.5], [1, 0.3], [0.5, 0.3], [1, 0.15], [0.5, 0.15]] as const) {
      table.push(hsv(hue * 15, saturation, value));
    }
  }
  table.push([51, 51, 51], [91, 91, 91], [132, 132, 132], [173, 173, 173], [214, 214, 214], [255, 255, 255]);
  aciTable = table;
  return table;
}

/** The AutoCAD colour index nearest to a colour (7 for black and white, which AutoCAD shows as the opposite of the screen). */
export function nearestAci(color: Rgb): number {
  if ((color[0] === 0 && color[1] === 0 && color[2] === 0) || (color[0] === 255 && color[1] === 255 && color[2] === 255)) return 7;
  const table = aci();
  let best = 1;
  let bestDistance = Number.POSITIVE_INFINITY;
  table.forEach((candidate, index) => {
    if (index === 6) return;
    const distance = (candidate[0] - color[0]) ** 2 + (candidate[1] - color[1]) ** 2 + (candidate[2] - color[2]) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index + 1;
    }
  });
  return best;
}

function nearestLineweight(widthPt: number): number {
  const hundredths = widthPt * POINT_TO_HUNDREDTH_MM;
  return LINEWEIGHTS.reduce((best, candidate) => (Math.abs(candidate - hundredths) < Math.abs(best - hundredths) ? candidate : best), LINEWEIGHTS[0]);
}

interface Properties {
  layer: string;
  color: Rgb;
  weight: number;
}

function propertyGroups(properties: Properties): string {
  const trueColor = (properties.color[0] << 16) | (properties.color[1] << 8) | properties.color[2];
  return code(8, properties.layer) + code(62, nearestAci(properties.color)) + code(370, properties.weight) + code(420, trueColor);
}

const lineEntity = (a: Point2D, b: Point2D, props: Properties): string =>
  code(0, 'LINE') + propertyGroups(props) + code(10, real(a.x)) + code(20, real(a.y)) + code(30, 0) + code(11, real(b.x)) + code(21, real(b.y)) + code(31, 0);

function lwpolyline(points: readonly Point2D[], closed: boolean, props: Properties): string {
  let text = code(0, 'LWPOLYLINE') + propertyGroups(props) + code(100, 'AcDbPolyline') + code(90, points.length) + code(70, closed ? 1 : 0);
  for (const point of points) text += code(10, real(point.x)) + code(20, real(point.y));
  return text;
}

function solid(points: readonly Point2D[], props: Properties): string {
  const [a, b, c, d] = [points[0], points[1], points[2], points[3] ?? points[2]];
  // The corners of a SOLID are in the order a, b, d, c.
  const order = [a, b, d, c];
  let text = code(0, 'SOLID') + propertyGroups(props);
  order.forEach((point, index) => {
    text += code(10 + index, real(point.x)) + code(20 + index, real(point.y)) + code(30 + index, 0);
  });
  return text;
}

const angleOf = (vector: Point2D): number => Math.atan2(vector.y, vector.x);

/** Flattened points of the commands of a path: a polyline for each sub-path, with whether it was closed. */
function flatten(commands: readonly PathCommand[]): Array<{ points: Point2D[]; closed: boolean }> {
  const paths: Array<{ points: Point2D[]; closed: boolean }> = [];
  let current: { points: Point2D[]; closed: boolean } | null = null;
  for (const command of commands) {
    if (command.op === 'M') {
      current = { points: [{ x: command.x, y: command.y }], closed: false };
      paths.push(current);
    } else if (current === null) {
      continue;
    } else if (command.op === 'L') {
      current.points.push({ x: command.x, y: command.y });
    } else if (command.op === 'C') {
      const from = current.points[current.points.length - 1];
      for (let step = 1; step <= CURVE_STEPS; step += 1) {
        const t = step / CURVE_STEPS;
        const u = 1 - t;
        current.points.push({
          x: u ** 3 * from.x + 3 * u * u * t * command.x1 + 3 * u * t * t * command.x2 + t ** 3 * command.x,
          y: u ** 3 * from.y + 3 * u * u * t * command.y1 + 3 * u * t * t * command.y2 + t ** 3 * command.y,
        });
      }
    } else {
      current.closed = true;
    }
  }
  return paths;
}

function isOrthogonal(xAxis: Point2D, yAxis: Point2D): boolean {
  const lengths = Math.hypot(xAxis.x, xAxis.y) * Math.hypot(yAxis.x, yAxis.y);
  return lengths > 0 && Math.abs(xAxis.x * yAxis.x + xAxis.y * yAxis.y) <= ORTHOGONAL_TOLERANCE * lengths;
}

const radians = (degrees: number): number => (degrees * Math.PI) / 180;
const normalizedDegrees = (value: number): number => ((value % 360) + 360) % 360;

function curveEntity(
  geometry: { center: Point2D; xAxis: Point2D; yAxis: Point2D },
  startDegrees: number,
  endDegrees: number,
  closed: boolean,
  props: Properties
): string | null {
  const { center, xAxis, yAxis } = geometry;
  if (!isOrthogonal(xAxis, yAxis)) return null;
  const mirrored = xAxis.x * yAxis.y - xAxis.y * yAxis.x < 0;
  const major = Math.hypot(xAxis.x, xAxis.y);
  const minor = Math.hypot(yAxis.x, yAxis.y);
  const base = (angleOf(xAxis) * 180) / Math.PI;
  const circular = Math.abs(major - minor) <= 1e-9 * Math.max(major, minor);
  if (circular && closed) {
    return code(0, 'CIRCLE') + propertyGroups(props) + code(100, 'AcDbCircle') + code(10, real(center.x)) + code(20, real(center.y)) + code(30, 0) + code(40, real(major));
  }
  if (circular) {
    const start = mirrored ? base - endDegrees : base + startDegrees;
    const end = mirrored ? base - startDegrees : base + endDegrees;
    return (
      code(0, 'ARC') + propertyGroups(props) + code(100, 'AcDbCircle') + code(10, real(center.x)) + code(20, real(center.y)) + code(30, 0) + code(40, real(major)) +
      code(100, 'AcDbArc') + code(50, real(normalizedDegrees(start))) + code(51, real(normalizedDegrees(end)))
    );
  }
  const [from, to] = mirrored ? [-endDegrees, -startDegrees] : [startDegrees, endDegrees];
  const start = closed ? 0 : radians(from);
  const end = closed ? 2 * Math.PI : radians(to);
  return (
    code(0, 'ELLIPSE') + propertyGroups(props) + code(100, 'AcDbEllipse') + code(10, real(center.x)) + code(20, real(center.y)) + code(30, 0) +
    code(11, real(xAxis.x)) + code(21, real(xAxis.y)) + code(31, 0) + code(40, real(minor / major)) + code(41, real(start)) + code(42, real(end))
  );
}

function textEntity(entity: NormalizedEntity, props: Properties, page: SheetPage): string | null {
  const layout = fitWhipText(entity, page, (text, heightPt, bold, italic) => measureHelveticaWidthPt(text, heightPt, bold, italic));
  if (layout === null) return null;
  const height = layout.heightPt / page.scale;
  if (!(height > 0)) return null;
  const at = layout.position;
  let out =
    code(0, 'TEXT') +
    propertyGroups(props) +
    code(100, 'AcDbText') +
    code(10, real(at.x)) +
    code(20, real(at.y)) +
    code(30, 0) +
    code(40, real(height)) +
    code(1, asciiText(layout.text)) +
    code(50, real(normalizedDegrees(layout.rotationDeg)));
  if (Math.abs(layout.scaleX - 1) > 1e-4) out += code(41, real(layout.scaleX));
  if (Math.abs(layout.shear) > 1e-4) out += code(51, real((Math.atan(layout.shear) * 180) / Math.PI));
  return out + code(100, 'AcDbText');
}

function entityRecords(entity: NormalizedEntity, props: Properties, page: SheetPage): string[] {
  const geometry = entity.geometry;
  switch (geometry.kind) {
    case 'line':
      return [lineEntity(geometry.points[0], geometry.points[1], props)];
    case 'polyline':
      return [lwpolyline(geometry.points, false, props)];
    case 'gouraud_polyline':
    case 'gouraud_polytriangle':
      return (gouraudParts(geometry) ?? []).map((part) =>
        part.filled ? solid(part.points, { ...props, color: part.color }) : lineEntity(part.points[0], part.points[1], { ...props, color: part.color })
      );
    case 'polygon': {
      const ink = entityInk(entity, page);
      return ink.fill !== null && geometry.points.length <= 4 ? [solid(geometry.points, props)] : [lwpolyline(geometry.points, true, props)];
    }
    case 'polytriangle':
    case 'textured_polytriangle': {
      const records: string[] = [];
      for (let index = 0; index + 2 < geometry.points.length; index += 1) {
        records.push(solid([geometry.points[index], geometry.points[index + 1], geometry.points[index + 2]], props));
      }
      return records;
    }
    case 'polymarker':
      return geometry.points.map((point) => code(0, 'POINT') + propertyGroups(props) + code(100, 'AcDbPoint') + code(10, real(point.x)) + code(20, real(point.y)) + code(30, 0));
    case 'circle': {
      const record = curveEntity(geometry, 0, 360, true, props);
      return record === null ? flattenedRecords(entity, props) : [record];
    }
    case 'arc': {
      const record = curveEntity(geometry, geometry.startAngleDegrees, geometry.endAngleDegrees, false, props);
      return record === null ? flattenedRecords(entity, props) : [record];
    }
    case 'ellipse': {
      const record = curveEntity(geometry, geometry.startAngleDegrees, geometry.endAngleDegrees, geometry.closed, props);
      return record === null ? flattenedRecords(entity, props) : [record];
    }
    case 'text': {
      if (entity.glyphOutline !== null) return flattenedFigures(entity, props);
      const record = textEntity(entity, props, page);
      return record === null ? [] : [record];
    }
    case 'image':
      reportConversionWarning('A picture of the sheet has no place in a DXF and is left out.');
      return [];
    default:
      return flattenedRecords(entity, props);
  }
}

function polylinesOf(commands: readonly PathCommand[], props: Properties): string[] {
  return flatten(commands)
    .filter((path) => path.points.length > 1)
    .map((path) => lwpolyline(path.points, path.closed, props));
}

function flattenedRecords(entity: NormalizedEntity, props: Properties): string[] {
  const commands = geometryCommands(entity.geometry);
  return commands === null ? [] : polylinesOf(commands, props);
}

function flattenedFigures(entity: NormalizedEntity, props: Properties): string[] {
  return entity.glyphOutline === null ? [] : polylinesOf(figureCommands(entity.glyphOutline), props);
}

/** The ASCII DXF of a sheet. */
export function sheetToDxf(drawn: NormalizedSheet): Buffer {
  const sheet = onPage(drawn);
  const page = sheetPage(sheet);
  const layers = new Set<string>([DEFAULT_LAYER]);
  const records: string[] = [];
  for (const entity of sheet.entities) {
    if (!entity.style.visible) continue;
    const ink = entityInk(entity, page);
    const color = (ink.stroke ?? ink.fill)?.color ?? ([0, 0, 0] as Rgb);
    const props: Properties = { layer: layerName(entity), color, weight: ink.stroke === null ? 0 : nearestLineweight(ink.stroke.width) };
    layers.add(props.layer);
    records.push(...entityRecords(entity, props, page));
  }
  const bounds = sheet.paperBounds ?? sheet.contentBounds ?? [0, 0, 1, 1];
  const units = sheet.units === null ? 0 : (INSUNITS[sheet.units.toLowerCase()] ?? 0);
  let text = code(0, 'SECTION') + code(2, 'HEADER') + code(9, '$ACADVER') + code(1, 'AC1015') + code(9, '$INSUNITS') + code(70, units);
  text += code(9, '$EXTMIN') + code(10, real(bounds[0])) + code(20, real(bounds[1])) + code(30, 0);
  text += code(9, '$EXTMAX') + code(10, real(bounds[2])) + code(20, real(bounds[3])) + code(30, 0) + code(0, 'ENDSEC');
  text += code(0, 'SECTION') + code(2, 'TABLES');
  text += code(0, 'TABLE') + code(2, 'LTYPE') + code(70, 1) + code(0, 'LTYPE') + code(2, 'CONTINUOUS') + code(70, 0) + code(3, 'Solid line') + code(72, 65) + code(73, 0) + code(40, 0) + code(0, 'ENDTAB');
  text += code(0, 'TABLE') + code(2, 'LAYER') + code(70, layers.size);
  for (const name of layers) text += code(0, 'LAYER') + code(2, name) + code(70, 0) + code(62, 7) + code(6, 'CONTINUOUS');
  text += code(0, 'ENDTAB') + code(0, 'ENDSEC');
  text += code(0, 'SECTION') + code(2, 'ENTITIES') + records.join('') + code(0, 'ENDSEC') + code(0, 'EOF');
  return Buffer.from(text, 'latin1');
}
