import { escapeMarkupAttribute, escapeMarkupText } from '../../text/escape';
import { colourHex } from './sketch-colour';
import { firstColour } from './sketch-paint';
import type { SkStyle, SkTextNode } from './sketch-model';
import { num, type SvgSheet } from './sketch-sheet';

const DEFAULT_FONT_SIZE = 12;
/** Ascent, descent and line height of the metric-compatible sans fonts, as fractions of the font size. */
const ASCENT = 0.905;
const DESCENT = 0.212;
const LINE_HEIGHT = 1.149;
const ANCHORS = ['start', 'middle', 'end'];
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const FACE_SEPARATOR = /[-,_ ]+/;
const BOLD_WORDS = /bold|demi|heavy|black/i;
const ITALIC_WORDS = /italic|oblique|slanted/i;

/** Families of the standard PostScript fonts, as the list of the closest fonts a machine has. */
const FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(helvetica|arial|swiss)/i, "Helvetica, Arial, 'Liberation Sans', 'Nimbus Sans', FreeSans, sans-serif"],
  [/^(times|timesnewroman|nimbusroman)/i, "Times, 'Times New Roman', 'Liberation Serif', 'Nimbus Roman', FreeSerif, serif"],
  [/^(courier|couriernew)/i, "Courier, 'Courier New', 'Liberation Mono', 'Nimbus Mono', FreeMono, monospace"],
  [/^(avantgarde|futura|gothic)/i, 'sans-serif'],
  [/^(newcenturyschlbk|palatino|bookman|garamond|georgia)/i, 'serif'],
];

interface FontChoice {
  family: string;
  bold: boolean;
  italic: boolean;
}

/** The font a style names: `Times-BoldItalic` of a Sketch file, or the family and face of an sK1 file, as CSS. */
export function fontOf(style: SkStyle): FontChoice {
  const name = style.fontFamily ?? 'Helvetica';
  let base = name;
  let face = style.fontFace ?? '';
  if (face === '' && name.includes('-')) {
    const cut = name.indexOf('-');
    base = name.slice(0, cut);
    face = name.slice(cut + 1);
  }
  const family = FAMILIES.find(([pattern]) => pattern.test(base.replace(FACE_SEPARATOR, '')))?.[1] ?? `'${base.replace(/['"\\]/g, '')}', sans-serif`;
  return { family, bold: BOLD_WORDS.test(face), italic: ITALIC_WORDS.test(face) };
}

/** The baseline of each line, downwards from the origin of the text, as the vertical alignment puts the block. */
function baselines(count: number, valign: number, size: number, lineHeight: number): number[] {
  const ascent = ASCENT * size;
  const descent = DESCENT * size;
  const blockHeight = (count - 1) * lineHeight + ascent + descent;
  const first = [0, -blockHeight / 2 + ascent, ascent, -descent - (count - 1) * lineHeight][valign] ?? 0;
  return Array.from({ length: count }, (_, i) => first + i * lineHeight);
}

export function fontSizeOf(style: SkStyle): number {
  return style.fontSize !== undefined && style.fontSize > 0 ? style.fontSize : DEFAULT_FONT_SIZE;
}

/** The text of the drawing as an SVG `<text>` with one `<tspan>` for each line, set in the text's own space (a point is a point, y up). */
export function textElement(sheet: SvgSheet, node: SkTextNode): string | null {
  const fill = node.style.fill;
  if (!fill) return null;
  const colour = firstColour(fill);
  const size = fontSizeOf(node.style);
  const font = fontOf(node.style);
  const [a, b, c, d, e, f] = node.trafo;
  const place = sheet.placement;
  // Text-local y is up, an SVG text is laid out downwards: the matrix flips it back, then maps the file's space onto the sheet.
  const matrix = [a, -b, -c, d, e - place.originX + place.offsetX, place.offsetY + place.height + place.originY - f].map(num).join(' ');
  const ys = baselines(node.lines.length, node.valign, size, size * LINE_HEIGHT * node.lineGap);
  const spans = node.lines
    .map((line, i) => `<tspan x="0" y="${num(ys[i])}">${escapeMarkupText(line.replace(CONTROL_CHARACTERS, ''))}</tspan>`)
    .join('');
  const weight = font.bold ? ' font-weight="bold"' : '';
  const slant = font.italic ? ' font-style="italic"' : '';
  const alpha = sheet.alphaOf(colour);
  const opacity = alpha < 1 ? ` fill-opacity="${num(alpha)}"` : '';
  return `<text transform="matrix(${matrix})" font-family="${escapeMarkupAttribute(font.family)}" font-size="${num(size)}"${weight}${slant} text-anchor="${ANCHORS[node.halign] ?? 'start'}" fill="${colourHex(colour)}"${opacity} xml:space="preserve">${spans}</text>`;
}

/** A box round the text for the extent of a drawing that states no page size: the advance of a line is taken as 0.55 of its size for each character. */
export function textBox(node: SkTextNode): Array<[number, number]> {
  const size = fontSizeOf(node.style);
  const width = Math.max(...node.lines.map((line) => line.length)) * size * 0.55;
  const left = [0, -width / 2, -width][node.halign] ?? 0;
  const ys = baselines(node.lines.length, node.valign, size, size * LINE_HEIGHT * node.lineGap);
  const top = -(ys[0] - ASCENT * size);
  const bottom = -(ys[ys.length - 1] + DESCENT * size);
  return [
    [left, top],
    [left + width, top],
    [left + width, bottom],
    [left, bottom],
  ];
}
