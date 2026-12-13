import { adobeCmykToStandardRgb } from '../cmyk-to-srgb';
import type { SkColour } from './sketch-model';
import type { SkValue } from './sketch-lexer';

const BYTE_MAX = 255;
const RGB_MASK = 0xff;
const SPOT_HEAD = 3;
const CMYK_CHANNELS = 4;
const RGB_CHANNELS = 3;

const BLACK: SkColour = { r: 0, g: 0, b: 0, a: 1 };

function unit(value: SkValue | undefined, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function numbers(items: readonly SkValue[], from: number, count: number): number[] | null {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const item = items[from + i];
    if (typeof item !== 'number') return null;
    out.push(unit(item));
  }
  return out;
}

function rgb(r: number, g: number, b: number, a: number): SkColour {
  return { r, g, b, a };
}

function fromCmyk(c: number, m: number, y: number, k: number, alpha: number): SkColour {
  const packed = adobeCmykToStandardRgb(Math.round(c * BYTE_MAX), Math.round(m * BYTE_MAX), Math.round(y * BYTE_MAX), Math.round(k * BYTE_MAX));
  return rgb(((packed >> 16) & RGB_MASK) / BYTE_MAX, ((packed >> 8) & RGB_MASK) / BYTE_MAX, (packed & RGB_MASK) / BYTE_MAX, alpha);
}

/** `["CMYK", [c, m, y, k], alpha, name]`: the form some converters write; the program's own loaders take such a colour as black. */
function fromModelList(model: string, values: SkValue, alpha: SkValue | undefined): SkColour | null {
  if (!Array.isArray(values)) return null;
  const a = unit(alpha, 1);
  if (model === 'RGB') {
    const rgbValues = numbers(values, 0, RGB_CHANNELS);
    return rgbValues && rgb(rgbValues[0], rgbValues[1], rgbValues[2], a);
  }
  if (model === 'CMYK') {
    const cmyk = numbers(values, 0, CMYK_CHANNELS);
    return cmyk && fromCmyk(cmyk[0], cmyk[1], cmyk[2], cmyk[3], a);
  }
  return null;
}

function fromNamedModel(items: readonly SkValue[]): SkColour | null {
  const model = items[0];
  const channels = (count: number): number[] | null => numbers(items, 1, count);
  const alphaAt = (index: number): number => (items.length > index ? unit(items[index], 1) : 1);
  let direct: SkColour | null = null;
  if (model === 'RGB') {
    const v = channels(RGB_CHANNELS);
    direct = v && rgb(v[0], v[1], v[2], alphaAt(RGB_CHANNELS + 1));
  } else if (model === 'CMYK') {
    const v = channels(CMYK_CHANNELS);
    direct = v && fromCmyk(v[0], v[1], v[2], v[3], alphaAt(CMYK_CHANNELS + 1));
  } else if (model === 'SPOT') {
    // ("SPOT", palette, name, r, g, b, c, m, y, k[, alpha]): the RGB equivalent is drawn.
    const v = numbers(items, SPOT_HEAD, RGB_CHANNELS);
    direct = v && rgb(v[0], v[1], v[2], alphaAt(SPOT_HEAD + RGB_CHANNELS + CMYK_CHANNELS));
  }
  return direct ?? (typeof model === 'string' ? fromModelList(model, items[1], items[2]) : null);
}

/** The colour a value names, or null when it names none (the caller draws black, as the original programs do). */
export function parseSkColour(value: SkValue | undefined): SkColour | null {
  if (!Array.isArray(value)) return null;
  if (value.length === RGB_CHANNELS && value.every((item) => typeof item === 'number')) {
    const v = numbers(value, 0, RGB_CHANNELS);
    return v && rgb(v[0], v[1], v[2], 1);
  }
  return fromNamedModel(value);
}

export function blackColour(): SkColour {
  return { ...BLACK };
}

const CHANNEL_HEX_BASE = 16;

function hexByte(channel: number): string {
  return Math.round(channel * BYTE_MAX).toString(CHANNEL_HEX_BASE).padStart(2, '0');
}

export function colourHex(colour: SkColour): string {
  return `#${hexByte(colour.r)}${hexByte(colour.g)}${hexByte(colour.b)}`;
}

/** The colour a fraction `t` of the way from `a` to `b`, linear in RGB. */
export function mixColour(a: SkColour, b: SkColour, t: number): SkColour {
  return rgb(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t, a.a + (b.a - a.a) * t);
}
