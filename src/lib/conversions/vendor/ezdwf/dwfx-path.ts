/*
 * Port of crates/ezdwf-core/src/dwfx/path.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 */
import { dwfErrors, type DwfError } from './dwf-error';
import { XPS_IDENTITY, type XpsPathFigure, type XpsPathGeometry, type XpsPathSegment, type XpsPoint } from './dwfx-model';

type Token = { command: string } | { number: number };

/** The mutable segment budget of a page, shared by every geometry of it. */
export interface SegmentBudget {
  remaining: number;
}

export function parseAbbreviatedGeometry(
  data: string,
  part: string,
  segmentBudget: SegmentBudget,
  segmentLimit: number,
  allowFillRule: boolean
): XpsPathGeometry {
  const tokens = tokenize(data, part);
  const parser = new GeometryParser(tokens, part, segmentBudget, segmentLimit);
  let fillRule = 'even_odd';
  if (parser.peekCommand() === 'F') {
    if (!allowFillRule) throw parser.error('FillRule command is not allowed in PathGeometry.Figures');
    parser.cursor += 1;
    const rule = parser.number('fill rule');
    if (rule === 0) fillRule = 'even_odd';
    else if (rule === 1) fillRule = 'nonzero';
    else throw parser.error(`fill rule must be 0 or 1, got ${rule}`);
  }
  parser.parse();
  return { fillRule, figures: parser.figures, data, transform: XPS_IDENTITY };
}

const COMMANDS = new Set('FMmLlHhVvCcQqSsAaZz');
const isWhitespace = (byte: number): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;
const isDigit = (byte: number): boolean => byte >= 0x30 && byte <= 0x39;
const isAlpha = (byte: number): boolean => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);

function tokenize(data: string, part: string): Token[] {
  const bytes = Buffer.from(data, 'utf-8');
  let cursor = 0;
  const tokens: Token[] = [];
  while (cursor < bytes.length) {
    while (cursor < bytes.length && (isWhitespace(bytes[cursor]) || bytes[cursor] === 0x2c)) cursor += 1;
    if (cursor === bytes.length) break;
    const byte = bytes[cursor];
    if (isAlpha(byte)) {
      const command = String.fromCharCode(byte);
      if (!COMMANDS.has(command)) {
        throw dwfErrors.invalidXps(part, `unsupported abbreviated geometry command ${JSON.stringify(command)} at byte ${cursor}`);
      }
      tokens.push({ command });
      cursor += 1;
      continue;
    }
    const start = cursor;
    if (bytes[cursor] === 0x2b || bytes[cursor] === 0x2d) cursor += 1;
    let digits = 0;
    while (cursor < bytes.length && isDigit(bytes[cursor])) {
      cursor += 1;
      digits += 1;
    }
    if (cursor < bytes.length && bytes[cursor] === 0x2e) {
      cursor += 1;
      while (cursor < bytes.length && isDigit(bytes[cursor])) {
        cursor += 1;
        digits += 1;
      }
    }
    if (digits === 0) throw dwfErrors.invalidXps(part, `expected geometry number at byte ${start}`);
    if (cursor < bytes.length && (bytes[cursor] === 0x65 || bytes[cursor] === 0x45)) {
      cursor += 1;
      if (cursor < bytes.length && (bytes[cursor] === 0x2b || bytes[cursor] === 0x2d)) cursor += 1;
      const exponentStart = cursor;
      while (cursor < bytes.length && isDigit(bytes[cursor])) cursor += 1;
      if (exponentStart === cursor) throw dwfErrors.invalidXps(part, `invalid geometry exponent at byte ${start}`);
    }
    const text = bytes.subarray(start, cursor).toString('latin1');
    const value = Number(text);
    if (!Number.isFinite(value)) throw dwfErrors.invalidXps(part, `geometry number is not finite: ${JSON.stringify(text)}`);
    tokens.push({ number: value });
  }
  return tokens;
}

class GeometryParser {
  cursor = 0;
  current: XpsPoint = { x: 0, y: 0 };
  currentFigure: XpsPathFigure | null = null;
  figures: XpsPathFigure[] = [];
  previousCubicControl: XpsPoint | null = null;
  command: string | null = null;

  constructor(
    private readonly tokens: Token[],
    private readonly part: string,
    private readonly segmentBudget: SegmentBudget,
    private readonly segmentLimit: number
  ) {}

  parse(): void {
    while (this.cursor < this.tokens.length) {
      const next = this.peekCommand();
      if (next !== null) {
        this.cursor += 1;
        this.command = next;
      }
      const command = this.command;
      if (command === null) throw this.error('geometry must begin with a Move command');
      const relative = command === command.toLowerCase();
      switch (command.toUpperCase()) {
        case 'M': {
          const point = this.point(relative, this.current, 'Move endpoint');
          this.finishFigure();
          this.current = point;
          this.currentFigure = { start: point, segments: [], closed: false, filled: true };
          this.previousCubicControl = null;
          // Point pairs after Move are implicit Line commands.
          this.command = relative ? 'l' : 'L';
          break;
        }
        case 'L': {
          this.requireFigure();
          const end = this.point(relative, this.current, 'Line endpoint');
          this.push({ kind: 'line', end, stroked: true, smoothJoin: false });
          break;
        }
        case 'H': {
          this.requireFigure();
          const x = this.number('Horizontal Line coordinate');
          this.push({ kind: 'line', end: { x: relative ? this.current.x + x : x, y: this.current.y }, stroked: true, smoothJoin: false });
          break;
        }
        case 'V': {
          this.requireFigure();
          const y = this.number('Vertical Line coordinate');
          this.push({ kind: 'line', end: { x: this.current.x, y: relative ? this.current.y + y : y }, stroked: true, smoothJoin: false });
          break;
        }
        case 'C': {
          this.requireFigure();
          const base = this.current;
          const control1 = this.point(relative, base, 'Cubic control point 1');
          const control2 = this.point(relative, base, 'Cubic control point 2');
          const end = this.point(relative, base, 'Cubic endpoint');
          this.push({ kind: 'cubic_bezier', control1, control2, end, stroked: true, smoothJoin: false });
          this.previousCubicControl = control2;
          break;
        }
        case 'Q': {
          this.requireFigure();
          const base = this.current;
          const control = this.point(relative, base, 'Quadratic control point');
          const end = this.point(relative, base, 'Quadratic endpoint');
          this.push({ kind: 'quadratic_bezier', control, end, stroked: true, smoothJoin: false });
          break;
        }
        case 'S': {
          this.requireFigure();
          const base = this.current;
          const previous = this.previousCubicControl;
          const control1 = previous === null ? base : { x: 2 * base.x - previous.x, y: 2 * base.y - previous.y };
          const control2 = this.point(relative, base, 'Smooth Cubic control point');
          const end = this.point(relative, base, 'Smooth Cubic endpoint');
          this.push({ kind: 'cubic_bezier', control1, control2, end, stroked: true, smoothJoin: false });
          this.previousCubicControl = control2;
          break;
        }
        case 'A': {
          this.requireFigure();
          const base = this.current;
          const radius = this.point(false, { x: 0, y: 0 }, 'Arc radius');
          const rotationDegrees = this.number('Arc rotation');
          const largeArc = this.flag('Arc large-arc flag');
          const sweepClockwise = this.flag('Arc sweep flag');
          const end = this.point(relative, base, 'Arc endpoint');
          this.push({
            kind: 'arc',
            radius: { x: Math.abs(radius.x), y: Math.abs(radius.y) },
            rotationDegrees,
            largeArc,
            sweepClockwise,
            end,
            stroked: true,
            smoothJoin: false,
          });
          break;
        }
        case 'Z': {
          if (this.currentFigure === null) throw this.error('Close command appeared before a Move');
          this.currentFigure.closed = true;
          this.current = this.currentFigure.start;
          this.previousCubicControl = null;
          this.command = null;
          break;
        }
        default:
          throw this.error(`unexpected command ${command}`);
      }
      const upper = command.toUpperCase();
      if (upper !== 'C' && upper !== 'S') this.previousCubicControl = null;
    }
    this.finishFigure();
    if (this.figures.length === 0) throw this.error('geometry contains no figures');
  }

  peekCommand(): string | null {
    const token = this.tokens[this.cursor];
    return token !== undefined && 'command' in token ? token.command : null;
  }

  number(context: string): number {
    const token = this.tokens[this.cursor];
    if (token === undefined) throw this.error(`${context} is truncated`);
    if ('command' in token) throw this.error(`${context} is missing before command ${JSON.stringify(token.command)}`);
    this.cursor += 1;
    return token.number;
  }

  flag(context: string): boolean {
    const value = this.number(context);
    if (value === 0) return false;
    if (value === 1) return true;
    throw this.error(`${context} must be 0 or 1, got ${value}`);
  }

  point(relative: boolean, base: XpsPoint, context: string): XpsPoint {
    const x = this.number(context);
    const y = this.number(context);
    return relative ? { x: base.x + x, y: base.y + y } : { x, y };
  }

  push(segment: XpsPathSegment): void {
    if (this.segmentBudget.remaining === 0) throw dwfErrors.xpsPathSegmentLimitExceeded(this.part, this.segmentLimit);
    this.segmentBudget.remaining -= 1;
    this.current = segment.end;
    (this.currentFigure as XpsPathFigure).segments.push(segment);
  }

  requireFigure(): void {
    if (this.currentFigure === null) throw this.error('drawing command appeared before a Move');
  }

  finishFigure(): void {
    if (this.currentFigure !== null) {
      this.figures.push(this.currentFigure);
      this.currentFigure = null;
    }
  }

  error(context: string): DwfError {
    return dwfErrors.invalidXps(this.part, context);
  }
}
