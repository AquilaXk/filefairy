import { blackColour, parseSkColour } from './sketch-colour';
import { UTF8_FATAL_DECODER } from '../../text/decoders';
import type { SkValue } from './sketch-lexer';
import { MAX_SKETCH_COORDINATE, MAX_SKETCH_GRADIENT_STOPS } from './sketch-limits';
import type { SkArrow, SkGradientStop, SkMatrix } from './sketch-model';

const UNICODE_ESCAPE = /\\u([0-9a-fA-F]{1,4})/g;

export function isNumber(value: SkValue | undefined): value is number {
  return typeof value === 'number';
}

/** The first `count` arguments as numbers, or null when one is missing or is not a number. */
export function numbersOf(args: readonly SkValue[], count: number): number[] | null {
  if (args.length < count) return null;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const value = args[i];
    if (!isNumber(value) || Math.abs(value) > MAX_SKETCH_COORDINATE) return null;
    out.push(value);
  }
  return out;
}

export function flagOf(value: SkValue | undefined, fallback: boolean): boolean {
  return isNumber(value) ? value !== 0 : fallback;
}

/** A transform argument: six numbers, or two for a translation. */
export function matrixOf(value: SkValue | undefined): SkMatrix | null {
  if (!Array.isArray(value)) return null;
  const v = numbersOf(value, value.length === 2 ? 2 : 6);
  if (!v || (value.length !== 2 && value.length < 6)) return null;
  return value.length === 2 ? [1, 0, 0, 1, v[0], v[1]] : [v[0], v[1], v[2], v[3], v[4], v[5]];
}

export function decodeBytes(bytes: Buffer): string {
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

/** The text of a string argument: its bytes read as UTF-8 (the older writers' Latin-1 when they are not), and `\uXXXX` escapes resolved. */
export function textOfString(value: string): string {
  const decoded = decodeBytes(Buffer.from(value, 'latin1'));
  return decoded.replace(UNICODE_ESCAPE, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

export function stopsOf(value: SkValue | undefined): SkGradientStop[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_SKETCH_GRADIENT_STOPS) return null;
  const stops: SkGradientStop[] = [];
  for (const item of value) {
    if (!Array.isArray(item) || !isNumber(item[0])) return null;
    const colour = parseSkColour(item[1]);
    stops.push({ pos: Math.min(1, Math.max(0, item[0])), colour: colour ?? blackColour() });
  }
  return stops.sort((a, b) => a.pos - b.pos);
}

export function arrowOf(value: SkValue | undefined): SkArrow | null {
  if (!Array.isArray(value) || !Array.isArray(value[0])) return null;
  const nodes: number[][] = [];
  for (const node of value[0]) {
    if (!Array.isArray(node) || (node.length !== 2 && node.length !== 6) || !node.every(isNumber)) return null;
    nodes.push(node as number[]);
  }
  return nodes.length >= 2 ? { nodes, closed: flagOf(value[1], false) } : null;
}

