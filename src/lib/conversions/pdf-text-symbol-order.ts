/*
 * Width-verified glyph-order recovery for cmap-less composite symbol and math-extension fonts
 * (`Wingdings`, `Wingdings 2`, `Wingdings 3`, `Webdings`, and BaKoMa `cmex10`).
 *
 * The `cmex10` 133-glyph order and advance widths come from the BaKoMa Computer Modern font
 * `cmex10.ttf` (redistributed by `matplotlib/matplotlib` commit
 * 372c1e78e10920c08976a3c1c18c4b917dba9fe6, `lib/matplotlib/mpl-data/fonts/ttf/cmex10.ttf`,
 * SHA-256 `af28f0c170723ac776a71bfa595aca09e98d15ae5c3d54ce19afd5619c96a905`,
 * original fonts at http://www.ctan.org/tex-archive/fonts/cm/ps-type1/bakoma):
 *
 *   BaKoMa Fonts Licence
 *   Copyright (C) 1994, 1995, Basil K. Malyshev. All Rights Reserved.
 *
 *   Permission to copy and distribute these fonts for any purpose is
 *   hereby granted without fee, provided that the above copyright notice,
 *   author statement and this permission notice appear in all copies of
 *   these fonts and related documentation.
 *
 *   Permission to modify and distribute modified fonts for any purpose is
 *   hereby granted without fee, provided that the above copyright notice,
 *   author statement, this permission notice and location of original
 *   fonts (http://www.ctan.org/tex-archive/fonts/cm/ps-type1/bakoma)
 *   appear in all copies of modified fonts and related documentation.
 *
 *   Permission to use these fonts (embedding into PostScript, PDF, SVG
 *   and printing by using any software) is hereby granted without fee.
 *
 * Glyph names for `cmex10` resolve through the Adobe Glyph List and pdf.js TeX additions
 * (`pdf-glyph-names.ts`, `pdf-glyph-list-pdfjs.ts`, `symbol-font-map.ts`).
 * The math fonts `cmmi` and `cmsy` of the Word and Distiller subsets read the same way from the BaKoMa `cmmi10` and `cmsy10`
 * tables of `pdf-bakoma-glyph-order.ts`: the glyph order of every design size is the one of size 10, the widths are scaled by
 * the design size, so the widths of the subset are checked against the size-10 widths as a ratio.
 * `Wingdings` (226 glyphs), `Wingdings 2` (220), `Wingdings 3` (211), and `Webdings` (227) use
 * factual advance-width fingerprints (`hmtx` in 1/1000 em) and GID-to-symbol-byte runs from their
 * standard TrueType symbol `cmap (3,0)` layout, paired with the Unicode 7.0 pictographic tables
 * already in `symbol-font-map.ts` (UTC L2/11-052, L2/12-368).
 */

import { CMMI10_NAMES, CMMI10_WIDTHS, CMSY10_NAMES, CMSY10_WIDTHS } from './pdf-bakoma-glyph-order';
import { SPECIAL_PRIVATE_USE_SYMBOLS } from './pdf-glyph-list-pdfjs';
import { glyphNameToText } from './pdf-glyph-names';
import type { CidText } from './standard-font-glyph-order';
import { mapCorporatePuaSymbol, mapSymbolFontCharacter, SYMBOL_FONT_PRIVATE_USE_BASE } from './symbol-font-map';
import { readAdvanceWidths } from './truetype-cmap';

/** Glyph space units of an em (ISO 32000-1 section 9.2.4). */
const GLYPH_SPACE_UNITS = 1000;
/** Allowed difference between an embedded advance width and the reference width, in 1/1000 em. */
const WIDTH_TOLERANCE = 1;
/** Longest font name accepted (ISO 32000-1 Annex C, 127 bytes). */
const MAX_NAME_LENGTH = 127;
const SUBSET_TAG = /^[A-Z]{6}\+/;
const FONT_NAME_SUFFIX = /(?:regular|mt)+$/;
/** First glyph id past .notdef, .null, and nonmarkingreturn. */
const FIRST_MAPPED_GID = 3;
const PRIVATE_USE_START = 0xe000;
const PRIVATE_USE_END = 0xf8ff;
const COMBINING_MARK = /^\p{M}/u;
/** The key of a `cmmi` or `cmsy` font of any design size (`cmmi7`, `cmsy10`) after `normalizedFontKey`. */
const MATH_FONT_KEY = /^cm(mi|sy)\d+$/;
/**
 * The widest range of the ratios between the widths of a subset of one design size and the size-10 widths. Measured on the
 * subsets of `govdocs1-002384.pdf`: exactly 1.000 for size 10 and 1.000 to 1.237 (`cmmi7`) and 1.000 to 1.224 (`cmsy7`) for size 7;
 * the narrower sizes above 10 stay under 1.
 */
const MATH_RATIO_MIN = 0.85;
const MATH_RATIO_MAX = 1.4;
/**
 * The glyph names of the BaKoMa math fonts that the Adobe Glyph List does not map, read as the character the glyph draws:
 * `epsilon1` is the lunate epsilon of TeX's `\epsilon` (cmmi slot 0x0F), drawn as "ϵ" on page 10 of `govdocs1-002384.pdf`
 * and 405 units wide (`epsilon`, the "ε" of `\varepsilon`, is 466).
 */
const MATH_NAME_TEXTS: ReadonlyMap<string, number> = new Map([['epsilon1', 0x03f5]]);

/** Contiguous run `[firstGid, lastGid, firstSymbolByte]` mapping GIDs to single-byte symbol codes. */
type SymbolGidRun = readonly [firstGid: number, lastGid: number, firstByte: number];

interface SymbolOrderSpec {
  readonly family: 'wingdings' | 'wingdings2' | 'wingdings3' | 'webdings';
  readonly runs: readonly SymbolGidRun[];
  readonly widths: readonly number[];
}

const WINGDINGS_SPEC: SymbolOrderSpec = {
  family: 'wingdings',
  runs: [
    [3, 55, 0x20], [56, 59, 0xfb], [60, 82, 0x55], [83, 84, 0x7d], [85, 86, 0x7b], [87, 94, 0x96],
    [95, 97, 0x78], [98, 119, 0x80], [120, 121, 0x9e], [122, 122, 0x6c], [123, 128, 0xa1], [129, 129, 0x6d],
    [130, 130, 0xa0], [131, 131, 0xa7], [132, 132, 0x6e], [133, 133, 0xa8], [134, 135, 0x6f], [136, 136, 0x72],
    [137, 137, 0x71], [138, 138, 0x77], [139, 139, 0x75], [140, 141, 0x73], [142, 152, 0xa9], [153, 153, 0x76],
    [154, 224, 0xb4], [225, 225, 0xff],
  ],
  widths: [
    500, 0, 750, 1000, 1030, 1145, 1301, 1344, 894, 1217, 458, 1084, 892, 1132, 1132, 1171,
    1171, 1441, 1443, 1096, 1343, 699, 699, 892, 554, 602, 1072, 948, 1078, 939, 891, 892,
    892, 891, 910, 910, 587, 793, 674, 674, 942, 942, 549, 549, 892, 843, 843, 843,
    1111, 660, 849, 1089, 888, 880, 650, 813, 635, 786, 892, 892, 747, 747, 723, 693,
    794, 885, 892, 896, 891, 1156, 1054, 964, 1090, 941, 933, 946, 1025, 929, 1096, 1065,
    780, 1050, 1271, 530, 530, 892, 892, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1060,
    1060, 891, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892,
    892, 892, 892, 892, 892, 892, 892, 892, 313, 458, 747, 891, 891, 891, 891, 891,
    953, 953, 313, 458, 747, 891, 891, 891, 891, 891, 578, 986, 458, 747, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 1048, 1048, 1048,
    1048, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1253, 1253, 794, 794, 891,
    891, 891, 891, 891, 891, 979, 979, 891, 891, 776, 776, 776, 776, 1067, 1067, 891,
    891, 873, 873, 873, 873, 891, 891, 811, 811, 1060, 811, 782, 782, 782, 782, 482,
    385, 1035,
  ],
};

const WINGDINGS_2_SPEC: SymbolOrderSpec = {
  family: 'wingdings2',
  runs: [[3, 97, 0x20], [98, 219, 0x80]],
  widths: [
    500, 0, 603, 1000, 1030, 1021, 1012, 1019, 1145, 999, 1084, 483, 699, 699, 892, 699,
    699, 892, 699, 699, 892, 699, 699, 1133, 1097, 892, 892, 892, 1133, 1060, 1060, 674,
    674, 946, 946, 946, 946, 941, 941, 941, 941, 511, 511, 511, 511, 575, 575, 575,
    575, 892, 645, 766, 892, 892, 892, 892, 891, 891, 892, 892, 1087, 843, 756, 771,
    480, 505, 422, 497, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 892, 892, 892, 892,
    892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892, 892,
    892, 892, 927, 927, 709, 709, 817, 650, 699, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 1000, 1000, 265, 361, 554, 891, 891, 891, 891, 891, 891,
    891, 265, 361, 554, 891, 891, 891, 891, 891, 891, 891, 891, 891, 305, 373, 441,
    713, 986, 986, 986, 986, 986, 265, 313, 361, 554, 747, 747, 530, 530, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 730, 891,
  ],
};

const WINGDINGS_3_SPEC: SymbolOrderSpec = {
  family: 'wingdings3',
  runs: [[3, 97, 0x20], [98, 210, 0x80]],
  widths: [
    500, 0, 603, 1000, 891, 891, 554, 554, 705, 705, 705, 705, 891, 891, 554, 554,
    819, 819, 554, 554, 554, 554, 554, 554, 554, 554, 554, 554, 554, 891, 891, 710,
    710, 710, 710, 981, 981, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891,
    891, 891, 891, 891, 891, 891, 1084, 891, 855, 544, 544, 811, 811, 942, 942, 942,
    942, 939, 939, 939, 939, 942, 942, 943, 943, 891, 891, 602, 602, 705, 705, 705,
    705, 891, 602, 979, 979, 979, 979, 879, 879, 879, 879, 879, 879, 879, 879, 530,
    530, 891, 891, 891, 891, 891, 891, 794, 794, 891, 891, 891, 891, 385, 385, 891,
    891, 482, 482, 891, 891, 578, 578, 891, 891, 771, 771, 891, 891, 434, 434, 891,
    891, 674, 674, 891, 891, 916, 916, 891, 891, 891, 891, 891, 891, 891, 385, 289,
    241, 192, 891, 891, 891, 891, 891, 530, 530, 674, 674, 795, 795, 578, 578, 439,
    439, 891, 891, 498, 498, 891, 891, 891, 891, 891, 891, 891, 891, 891, 891, 630,
    630, 630, 630, 958, 958, 891, 891, 752, 752, 752, 752, 1023, 1023, 891, 891, 824,
    824, 824, 824, 1112, 1112, 891, 891, 920, 920, 920, 920, 265, 265, 603, 603, 374,
    374, 603, 603,
  ],
};

const WEBDINGS_SPEC: SymbolOrderSpec = {
  family: 'webdings',
  runs: [
    [3, 97, 0x20], [98, 126, 0x80], [127, 128, 0xd2], [129, 131, 0x9d], [132, 179, 0xa2],
    [180, 180, 0xa1], [181, 188, 0xd4], [189, 189, 0xa0], [190, 225, 0xdc],
  ],
  widths: [
    500, 0, 500, 500, 1000, 1000, 1000, 1000, 990, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 537, 537, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    559, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1221,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 672, 672,
    1000, 843, 517, 1000, 1000, 1000, 1000, 428, 605, 1000, 1000, 1000, 1000, 663, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000,
    1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1292, 1000, 1000,
    1000, 1000, 500,
  ],
};

const SYMBOL_SPECS: ReadonlyMap<string, SymbolOrderSpec> = new Map([
  ['wingdings', WINGDINGS_SPEC],
  ['wingdings2', WINGDINGS_2_SPEC],
  ['wingdings3', WINGDINGS_3_SPEC],
  ['webdings', WEBDINGS_SPEC],
]);

/** BaKoMa `cmex10.ttf` 133 advance widths in 1/1000 em. */
const CMEX10_WIDTHS: readonly number[] = [
  750, 0, 0, 944, 1111, 527, 666, 666, 833, 833, 944, 527, 450, 472, 833, 555,
  666, 450, 1111, 833, 1444, 1000, 777, 1111, 1277, 1000, 1000, 1111, 1111, 472, 1055, 1055,
  1111, 527, 777, 611, 472, 1111, 527, 666, 1111, 833, 1277, 666, 450, 555, 833, 1000,
  1000, 450, 1511, 1444, 555, 1000, 777, 1511, 555, 1444, 1055, 1511, 1111, 472, 1055, 611,
  472, 583, 638, 875, 458, 555, 750, 638, 875, 875, 416, 577, 750, 805, 666, 875,
  472, 597, 1044, 805, 888, 666, 472, 736, 791, 1277, 888, 888, 583, 527, 583, 811,
  888, 472, 583, 638, 0, 333, 583, 638, 875, 458, 577, 750, 805, 666, 875, 416,
  597, 750, 805, 0, 666, 666, 472, 736, 1044, 1277, 888, 666, 472, 527, 791, 811,
  888, 888, 583, 583, 583,
];

/** BaKoMa `cmex10.ttf` `post` table glyph names for glyph ids 0..132. */
const CMEX10_NAMES: readonly string[] = [
  '', '', '', 'producttext', 'logicalanddisplay', 'floorrightBig', 'arrowtp', 'arrowvertex',
  'unionsqtext', 'uniontext', 'coproducttext', 'ceilingrightBig', 'bracehtipdownleft', 'contintegraltext', 'unionmultitext', 'hatwide',
  'bracerightBig', 'bracehtipupleft', 'circledottext', 'logicalortext', 'hatwidest', 'radicalBig', 'arrowdbltp', 'circleplustext',
  'productdisplay', 'tildewider', 'radicalBigg', 'circlemultiplytext', 'uniondisplay', 'bracketleftBig', 'radicalvertex', 'summationtext',
  'unionmultidisplay', 'floorleftBig', 'arrowvertexdbl', 'angbracketrightBig', 'integraltext', 'logicalordisplay', 'ceilingleftBig', 'arrowbt',
  'unionsqdisplay', 'intersectiontext', 'coproductdisplay', 'braceleftBig', 'bracehtipdownright', 'contintegraldisplay', 'logicalandtext', 'hatwider',
  'radicalbig', 'bracehtipupright', 'circledotdisplay', 'summationdisplay', 'tildewide', 'radicalbigg', 'arrowdblbt', 'circleplusdisplay',
  'integraldisplay', 'tildewidest', 'radicalbt', 'circlemultiplydisplay', 'intersectiondisplay', 'bracketrightBig', 'radicaltp', 'angbracketleftBig',
  'angbracketrightbig', 'ceilingleftbigg', 'floorrightBigg', 'parenlefttp', 'parenleftbig', 'vextenddouble', 'braceleftbigg', 'ceilingrightBigg',
  'parenleftbt', 'parenrighttp', 'bracketleftbig', 'backslashbig', 'angbracketleftbigg', 'bracerightBigg', 'bracketleftex', 'parenrightbt',
  'floorleftbig', 'parenrightBig', 'slashbigg', 'angbracketrightBigg', 'bracelefttp', 'bracketrightex', 'ceilingleftbig', 'parenrightbigg',
  'parenleftBigg', 'backslashBigg', 'braceleftbt', 'bracerighttp', 'braceleftbig', 'bracketrightbigg', 'bracketleftBigg', 'backslashBig',
  'bracerightbt', 'angbracketleftbig', 'floorrightbigg', 'floorleftBigg', 'space', 'vextendsingle', 'ceilingrightbigg', 'ceilingleftBigg',
  'parenleftex', 'parenrightbig', 'slashbig', 'bracerightbigg', 'braceleftBigg', 'bracketlefttp', 'parenrightex', 'bracketrightbig',
  'parenleftBig', 'angbracketrightbigg', 'angbracketleftBigg', 'hardspace', 'bracketleftbt', 'bracketrighttp', 'floorrightbig', 'parenleftbigg',
  'backslashbigg', 'slashBigg', 'braceleftmid', 'bracketrightbt', 'ceilingrightbig', 'bracketleftbigg', 'parenrightBigg', 'slashBig',
  'braceex', 'bracerightmid', 'bracerightbig', 'floorleftbigg', 'bracketrightBigg',
];

let cmex10CodePoints: Uint32Array | undefined;
const symbolCodePointsCache = new Map<SymbolOrderSpec['family'], Uint32Array>();

function normalizedFontKey(name: string | null): string | null {
  if (name === null || name.length === 0 || name.length > MAX_NAME_LENGTH) return null;
  return name.replace(SUBSET_TAG, '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(FONT_NAME_SUFFIX, '');
}

function resolveCmexGlyph(name: string): number {
  if (name === '') return 0;
  const named = MATH_NAME_TEXTS.get(name);
  if (named !== undefined) return named;
  if (name === 'space') return 0x0020;
  if (name === 'hardspace') return 0x00a0;
  const text = glyphNameToText(name);
  if (text === null || COMBINING_MARK.test(text)) return 0;
  let cp = text.codePointAt(0) as number;
  const corporate = mapCorporatePuaSymbol(cp);
  if (corporate !== undefined) cp = corporate.codePointAt(0) as number;
  else if (SPECIAL_PRIVATE_USE_SYMBOLS[cp] !== undefined) cp = SPECIAL_PRIVATE_USE_SYMBOLS[cp];
  return cp >= PRIVATE_USE_START && cp <= PRIVATE_USE_END ? 0 : cp;
}

function cmex10Table(): Uint32Array {
  cmex10CodePoints ??= Uint32Array.from(CMEX10_NAMES, resolveCmexGlyph);
  return cmex10CodePoints;
}

interface MathFontReference {
  readonly widths: readonly number[];
  readonly names: readonly string[];
}

const MATH_FONTS: ReadonlyMap<string, MathFontReference> = new Map([
  ['mi', { widths: CMMI10_WIDTHS, names: CMMI10_NAMES }],
  ['sy', { widths: CMSY10_WIDTHS, names: CMSY10_NAMES }],
]);
const mathCodePoints = new Map<MathFontReference, Uint32Array>();

function mathTableOf(reference: MathFontReference): Uint32Array {
  let table = mathCodePoints.get(reference);
  if (table === undefined) {
    table = Uint32Array.from(reference.names, resolveCmexGlyph);
    mathCodePoints.set(reference, table);
  }
  return table;
}

/** Whether `width` (1/1000 em) is the reference width of a glyph in the ratio band of a design size: both zero, or both above zero. */
function withinMathRatio(width: number, reference: number): boolean {
  if (reference === 0 || width === 0) return reference === width;
  const ratio = width / reference;
  return ratio >= MATH_RATIO_MIN && ratio <= MATH_RATIO_MAX;
}

/**
 * Whether the subset has the glyphs of the size-10 reference, scaled by its design size: the same glyph count, every advance in the
 * ratio band, the same glyphs of no width, and each /W width of a CID the width of its glyph.
 */
function mathWidthsMatchReference(program: Buffer, reference: readonly number[], cidWidths: (first: number, last: number) => Map<number, number>): boolean {
  const advances = readAdvanceWidths(program);
  if (advances === null || advances.length !== reference.length) return false;
  for (let gid = 0; gid < reference.length; gid++) {
    if (!withinMathRatio(advances[gid] * GLYPH_SPACE_UNITS, reference[gid])) return false;
  }
  for (const [cid, width] of cidWidths(FIRST_MAPPED_GID, reference.length - 1)) {
    if (!(Math.abs(width - advances[cid] * GLYPH_SPACE_UNITS) <= WIDTH_TOLERANCE)) return false;
  }
  return true;
}

function symbolTableOf(spec: SymbolOrderSpec): Uint32Array {
  let table = symbolCodePointsCache.get(spec.family);
  if (table === undefined) {
    table = new Uint32Array(spec.widths.length);
    for (const [firstGid, lastGid, firstByte] of spec.runs) {
      for (let gid = firstGid; gid <= lastGid; gid++) {
        const mapped = mapSymbolFontCharacter(spec.family, SYMBOL_FONT_PRIVATE_USE_BASE + firstByte + (gid - firstGid));
        if (mapped !== undefined) table[gid] = mapped.codePointAt(0) as number;
      }
    }
    symbolCodePointsCache.set(spec.family, table);
  }
  return table;
}

/** Verifies every embedded `hmtx` advance width and every `/W` width in range against `reference` within `WIDTH_TOLERANCE`. */
function widthsMatchReference(
  program: Buffer,
  reference: readonly number[],
  cidWidths: (first: number, last: number) => Map<number, number>
): boolean {
  const advances = readAdvanceWidths(program);
  if (advances === null || advances.length !== reference.length) return false;
  for (let gid = 0; gid < reference.length; gid++) {
    if (!(Math.abs(advances[gid] * GLYPH_SPACE_UNITS - reference[gid]) <= WIDTH_TOLERANCE)) return false;
  }
  for (const [cid, width] of cidWidths(FIRST_MAPPED_GID, reference.length - 1)) {
    if (!(Math.abs(width - reference[cid]) <= WIDTH_TOLERANCE)) return false;
  }
  return true;
}

/**
 * Width-verified CID-to-Unicode entries for cmap-less/post-less `Identity-H` composite fonts
 * (`Wingdings`, `Wingdings 2`, `Wingdings 3`, `Webdings`, and BaKoMa `cmex10`, `cmmi` and `cmsy`).
 * Returns `[]` unless both the font name and every `hmtx` and `/W` width match the reference table.
 */
export function symbolOrderTexts(
  name: string | null,
  program: Buffer,
  cidWidths: (first: number, last: number) => Map<number, number>,
  keepIdentity: boolean
): CidText[] {
  const key = normalizedFontKey(name);
  if (key === null) return [];
  let referenceWidths: readonly number[];
  let codePoints: Uint32Array;
  if (key === 'cmex10') {
    referenceWidths = CMEX10_WIDTHS;
    codePoints = cmex10Table();
  } else if (MATH_FONT_KEY.test(key)) {
    const math = MATH_FONTS.get(key.slice(2, 4)) as MathFontReference;
    if (!mathWidthsMatchReference(program, math.widths, cidWidths)) return [];
    return tableEntries(mathTableOf(math), keepIdentity);
  } else {
    const spec = SYMBOL_SPECS.get(key);
    if (spec === undefined) return [];
    referenceWidths = spec.widths;
    codePoints = symbolTableOf(spec);
  }
  if (!widthsMatchReference(program, referenceWidths, cidWidths)) return [];
  return tableEntries(codePoints, keepIdentity);
}

/** The CIDs of a table that have a character, from the first glyph past .notdef, .null and nonmarkingreturn. */
function tableEntries(codePoints: Uint32Array, keepIdentity: boolean): CidText[] {
  const entries: CidText[] = [];
  for (let gid = FIRST_MAPPED_GID; gid < codePoints.length; gid++) {
    const cp = codePoints[gid];
    if (cp !== 0 && (keepIdentity || cp !== gid)) entries.push([gid, cp]);
  }
  return entries;
}
