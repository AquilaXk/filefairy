import { UnsupportedOptionError } from '../../types';

const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_COLOR = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i;
const CHANNEL_MAX = 255;

export interface ParsedPdfColor {
  /** Normalized `[0, 1]` PDF color components. */
  r: number;
  g: number;
  b: number;
  /** Integer `[0, 255]` raster pixel channels. */
  byteR: number;
  byteG: number;
  byteB: number;
}

/**
 * Parses a CSS `#rgb`, `#rrggbb`, or `rgb(r,g,b)` color string into normalized PDF and 8-bit RGB channels.
 * Rejects any out-of-range channel or non-matching string.
 */
export function parsePdfColor(colorStr: string, optionName: string): ParsedPdfColor {
  const str = colorStr.trim();
  const hex = HEX_COLOR.exec(str);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join('') : hex[1];
    const byteR = Number.parseInt(digits.slice(0, 2), 16);
    const byteG = Number.parseInt(digits.slice(2, 4), 16);
    const byteB = Number.parseInt(digits.slice(4, 6), 16);
    return {
      r: byteR / CHANNEL_MAX,
      g: byteG / CHANNEL_MAX,
      b: byteB / CHANNEL_MAX,
      byteR,
      byteG,
      byteB,
    };
  }
  const channels = RGB_COLOR.exec(str)?.slice(1, 4).map((v) => Number.parseInt(v, 10));
  if (channels && channels.every((v) => v <= CHANNEL_MAX)) {
    const [byteR, byteG, byteB] = channels;
    return {
      r: byteR / CHANNEL_MAX,
      g: byteG / CHANNEL_MAX,
      b: byteB / CHANNEL_MAX,
      byteR,
      byteG,
      byteB,
    };
  }
  throw new UnsupportedOptionError(
    `Option "${optionName}" value "${colorStr}" must be a #rgb, #rrggbb, or rgb(r,g,b) color.`
  );
}
