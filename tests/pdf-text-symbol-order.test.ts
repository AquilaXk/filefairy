import { describe, expect, it } from 'vitest';
import { InflateBudget } from '../src/lib/conversions/bounded-inflate';
import { withFontProgramToUnicode } from '../src/lib/conversions/pdf-font-tounicode';
import { advpMathSymbolTexts, amsSymbolTexts, isAdvpMathSymbolFont, psowstdutchQuoteTexts } from '../src/lib/conversions/pdf-glyph-number-fonts';
import { linePitch } from '../src/lib/conversions/pdf-layout/paragraphs';
import type { LayoutLine } from '../src/lib/conversions/pdf-layout/types';
import { mapOpenSymbolAccent, mapOpenSymbolCharacter } from '../src/lib/conversions/pdf-opensymbol-map';
import { FontTable, readPageContent, type ContentPage } from '../src/lib/conversions/pdf-text-content';
import { symbolOrderTexts } from '../src/lib/conversions/pdf-text-symbol-order';
import { PDF_TEXT_MAX_CHARS_PER_PAGE, PdfTextGeometryError } from '../src/lib/conversions/pdf-text-types';
import { type3GlyphTexts } from '../src/lib/conversions/pdf-type3-tounicode';
import { readAdvanceWidths } from '../src/lib/conversions/truetype-cmap';
import { requireRealworldSample } from './helpers/realworld-sample';
import { syntheticSfnt } from './helpers/synthetic-sfnt';
import { assertPdfStreamsWithinLimits } from '../src/lib/conversions/pdf-stream-guard';

const emptyWidths = (): Map<number, number> => new Map();

function fakePage(
  fontsById: Record<string, { name: string; type?: string }>,
  opsList: { fnArray: number[]; argsArray: unknown[][] } = { fnArray: [], argsArray: [] }
): ContentPage {
  return {
    getViewport: () => ({
      width: 612,
      height: 792,
      convertToViewportPoint: (x: number, y: number): [number, number] => [x, 792 - y],
    }),
    getOperatorList: async () => opsList,
    commonObjs: {
      has: (id: string) => id in fontsById,
      get: (id: string) => fontsById[id] ?? null,
    },
    objs: {
      has: () => false,
      get: () => null,
    },
  };
}

function layoutLine(text: string, baseline: number, x0: number, x1: number, size = 10): LayoutLine {
  const box = { x0, y0: baseline - size, x1, y1: baseline };
  return {
    text,
    runs: [{ text, bold: false, italic: false, monospace: false }],
    box,
    pageBox: box,
    baseline,
    size,
    bold: false,
    italic: false,
    monospace: false,
    rtl: false,
    vertical: false,
    fontKey: 'Times',
  };
}

/** Minimal valid single-page PDF holding one simple Type1 font without /ToUnicode for incremental update tests. */
function simpleFontPdf(fontDictBody: string): Buffer {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    `4 0 obj\n${fontDictBody}\nendobj\n`,
    '5 0 obj\n<< /Length 22 >>\nstream\nBT /F1 12 Tf (\x01\x02) Tj ET\nendstream\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(out.length);
    out += obj;
  }
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Expands `[width, count]` run-length pairs into an advance-width array. */
function expandRuns(runs: ReadonlyArray<readonly [width: number, count: number]>): number[] {
  const out: number[] = [];
  for (const [width, count] of runs) {
    for (let i = 0; i < count; i++) out.push(width);
  }
  return out;
}

const WINGDINGS_2_RUNS: ReadonlyArray<readonly [number, number]> = [
  [500, 1], [0, 1], [603, 1], [1000, 1], [1030, 1], [1021, 1], [1012, 1], [1019, 1], [1145, 1], [999, 1], [1084, 1], [483, 1],
  [699, 2], [892, 1], [699, 2], [892, 1], [699, 2], [892, 1], [699, 2], [1133, 1], [1097, 1], [892, 3], [1133, 1], [1060, 2],
  [674, 2], [946, 4], [941, 4], [511, 4], [575, 4], [892, 1], [645, 1], [766, 1], [892, 4], [891, 2], [892, 2], [1087, 1],
  [843, 1], [756, 1], [771, 1], [480, 1], [505, 1], [422, 1], [497, 1], [1000, 8], [892, 22], [927, 2], [709, 2], [817, 1],
  [650, 1], [699, 1], [891, 12], [1000, 2], [265, 1], [361, 1], [554, 1], [891, 7], [265, 1], [361, 1], [554, 1], [891, 9],
  [305, 1], [373, 1], [441, 1], [713, 1], [986, 5], [265, 1], [313, 1], [361, 1], [554, 1], [747, 2], [530, 2], [891, 60],
  [730, 1], [891, 1],
];

const WINGDINGS_3_RUNS: ReadonlyArray<readonly [number, number]> = [
  [500, 1], [0, 1], [603, 1], [1000, 1], [891, 2], [554, 2], [705, 4], [891, 2], [554, 2], [819, 2], [554, 11], [891, 2],
  [710, 4], [981, 2], [891, 17], [1084, 1], [891, 1], [855, 1], [544, 2], [811, 2], [942, 4], [939, 4], [942, 2], [943, 2],
  [891, 2], [602, 2], [705, 4], [891, 1], [602, 1], [979, 4], [879, 8], [530, 2], [891, 6], [794, 2], [891, 4], [385, 2],
  [891, 2], [482, 2], [891, 2], [578, 2], [891, 2], [771, 2], [891, 2], [434, 2], [891, 2], [674, 2], [891, 2], [916, 2],
  [891, 7], [385, 1], [289, 1], [241, 1], [192, 1], [891, 5], [530, 2], [674, 2], [795, 2], [578, 2], [439, 2], [891, 2],
  [498, 2], [891, 10], [630, 4], [958, 2], [891, 2], [752, 4], [1023, 2], [891, 2], [824, 4], [1112, 2], [891, 2], [920, 4],
  [265, 2], [603, 2], [374, 2], [603, 2],
];

/** Independent 227-glyph Webdings advance widths in 1/1000 em (default 1000 em with the 18 non-1000 slots). */
function webdings227Widths(): number[] {
  const widths = new Array<number>(227).fill(1000);
  const nonEm: ReadonlyArray<readonly [gid: number, width: number]> = [
    [0, 500], [1, 0], [2, 500], [3, 500], [8, 990], [58, 537], [59, 537], [80, 559], [111, 1221],
    [158, 672], [159, 672], [161, 843], [162, 517], [167, 428], [168, 605], [173, 663], [221, 1292], [226, 500],
  ];
  for (const [gid, width] of nonEm) widths[gid] = width;
  return widths;
}

describe('symbolOrderTexts (width-verified cmap-less composite symbol and cmex10 fonts)', () => {
  it('recovers Wingdings glyph order from real embedded hmtx tables and fails closed on perturbed widths', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'gd-070040.pdf');
    const doc = assertPdfStreamsWithinLimits(bytes);
    const wingdings = doc.compositeFonts(200, new InflateBudget(64 * 1024 * 1024)).find((font) => /Wingdings$/i.test(font.descendantName ?? ''));
    expect(wingdings).toBeDefined();
    const program = wingdings!.trueTypeProgram()!;
    const mapped = new Map(symbolOrderTexts(wingdings!.descendantName, program, wingdings!.cidWidths, true));
    expect(mapped.get(0x83)).toBe(0x25aa); // ▪ small square bullet
    expect(mapped.get(0x87)).toBe(0x1f790); // 🞐 bold white square checkbox
    expect(mapped.get(0x89)).toBe(0x2751); // ❏ shadowed white square
    expect(mapped.get(0xce)).toBe(0x1f87a); // ➔ rightwards heavy barb arrow
    expect(mapped.has(225)).toBe(false); // 0xFF Windows logo has no Unicode scalar

    // Repeated Regular/MT suffixes normalize cleanly too.
    expect(symbolOrderTexts('ABCDEF+Wingdings-RegularMT', program, wingdings!.cidWidths, true)).toHaveLength(222);

    // Perturb a single advance width beyond WIDTH_TOLERANCE = 1 -> fail closed.
    const advances = [...readAdvanceWidths(program)!].map((w) => Math.round(w * 1000));
    advances[10] += 5;
    expect(symbolOrderTexts('ABCDEF+Wingdings', syntheticSfnt(advances), emptyWidths, true)).toEqual([]);

    // Mismatched /W width -> fail closed even when hmtx matches.
    const badW = () => new Map([[0x83, 999]]);
    expect(symbolOrderTexts('ABCDEF+Wingdings', program, badW, true)).toEqual([]);
  });

  it('recovers all 223 mapped glyphs of 227-glyph Webdings and rejects truncated 226-glyph or shifted hmtx tables', () => {
    const widths = webdings227Widths();
    const program = syntheticSfnt(widths, 2048);
    const entries = symbolOrderTexts('ABCDEF+Webdings', program, () => new Map([[221, 1292], [225, 1000]]), true);
    expect(entries).toHaveLength(223);
    const mapped = new Map(entries);
    expect(mapped.get(3)).toBe(0x0020); // space
    expect(mapped.get(4)).toBe(0x1f577); // 🕷 spider
    expect(mapped.get(127)).toBe(0x1f4e5); // 📥 inbox tray
    expect(mapped.get(221)).toBe(0x1f5fa); // 🗺 worldmap (width 1292)
    expect(mapped.get(225)).toBe(0x1f54a); // 🕊 peace dove
    expect(mapped.has(226)).toBe(false); // trailing .notdef width 500 stays unmapped

    // Truncating Webdings to 226 glyphs or perturbing GID 221 fails closed.
    expect(symbolOrderTexts('ABCDEF+Webdings', syntheticSfnt(widths.slice(0, 226), 2048), emptyWidths, true)).toEqual([]);
    const perturbed = [...widths];
    perturbed[221] = 1000;
    expect(symbolOrderTexts('ABCDEF+Webdings', syntheticSfnt(perturbed, 2048), emptyWidths, true)).toEqual([]);
  });

  it('recovers Wingdings 2 (220 glyphs) and Wingdings 3 (211 glyphs) and rejects width mismatches fail-closed', () => {
    const w2 = expandRuns(WINGDINGS_2_RUNS);
    const entries2 = symbolOrderTexts('ABCDEF+Wingdings 2', syntheticSfnt(w2, 2048), () => new Map([[51, 766], [219, 891]]), true);
    expect(entries2).toHaveLength(217);
    const map2 = new Map(entries2);
    expect(map2.get(3)).toBe(0x0020);
    expect(map2.get(51)).toBe(0x1f5f8); // 🗸 light check mark
    expect(map2.get(98)).toBe(0x2609); // ☉ sun
    expect(map2.get(219)).toBe(0x2042); // ⁂ asterism
    const badW2 = [...w2];
    badW2[51] = 500;
    expect(symbolOrderTexts('ABCDEF+Wingdings 2', syntheticSfnt(badW2, 2048), emptyWidths, true)).toEqual([]);

    const w3 = expandRuns(WINGDINGS_3_RUNS);
    const entries3 = symbolOrderTexts('ABCDEF+Wingdings 3', syntheticSfnt(w3, 2048), () => new Map([[4, 891], [210, 603]]), true);
    expect(entries3).toHaveLength(208);
    const map3 = new Map(entries3);
    expect(map3.get(3)).toBe(0x0020);
    expect(map3.get(4)).toBe(0x2b60); // ⭠ leftwards triangle-headed arrow
    expect(map3.get(98)).toBe(0x1f783); // 🞃 black right-pointing isosceles right triangle
    expect(map3.get(210)).toBe(0x1f897); // 🢗 downwards compressed arrow
    expect(symbolOrderTexts('ABCDEF+Wingdings 3', syntheticSfnt(w3, 2048), () => new Map([[4, 500]]), true)).toEqual([]);
  });

  it('recovers BaKoMa cmex10 big operators and delimiters while omitting standalone wide hats', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'govdocs1-002384.pdf');
    const doc = assertPdfStreamsWithinLimits(bytes);
    const cmex = doc.compositeFonts(200, new InflateBudget(64 * 1024 * 1024)).find((font) => /cmex10$/i.test(font.descendantName ?? ''));
    expect(cmex).toBeDefined();
    const program = cmex!.trueTypeProgram()!;
    const mapped = new Map(symbolOrderTexts(cmex!.descendantName, program, cmex!.cidWidths, true));
    expect(mapped.get(0x03)).toBe(0x220f); // ∏ producttext
    expect(mapped.get(0x33)).toBe(0x2211); // ∑ summationdisplay
    expect(mapped.get(0x38)).toBe(0x222b); // ∫ integraldisplay
    expect(mapped.get(0x43)).toBe(0x239b); // ⎛ parenlefttp
    expect(mapped.get(0x4f)).toBe(0x23a0); // ⎠ parenrightbt
    expect(mapped.get(0x80)).toBe(0x23aa); // ⎪ braceex
    expect(mapped.has(15)).toBe(false); // hatwide combining accent omitted
    expect(mapped.has(20)).toBe(false); // hatwidest omitted
    expect(mapped.has(47)).toBe(false); // hatwider omitted

    // Truncated glyph count -> fail closed.
    const shortWidths = [...readAdvanceWidths(program)!].slice(0, 100).map((w) => Math.round(w * 1000));
    expect(symbolOrderTexts('KOEIOI+cmex10', syntheticSfnt(shortWidths), emptyWidths, true)).toEqual([]);
  });

  it('refuses unknown, overlong, or corrupt font inputs fail-closed', () => {
    expect(symbolOrderTexts(null, Buffer.alloc(16), emptyWidths, true)).toEqual([]);
    expect(symbolOrderTexts('A'.repeat(128), Buffer.alloc(16), emptyWidths, true)).toEqual([]);
    expect(symbolOrderTexts('Arial', Buffer.alloc(16), emptyWidths, true)).toEqual([]);
    expect(symbolOrderTexts('KOEIEL+cmmi10', Buffer.alloc(16), emptyWidths, true)).toEqual([]);
    expect(symbolOrderTexts('ABCDEF+Wingdings', Buffer.from('not-an-sfnt'), emptyWidths, true)).toEqual([]);
  });
});

describe('advpMathSymbolTexts (AdvP4C4E74 C0/C1 width-verified mapping)', () => {
  it('maps C0 to minus and C1 to middle dot when AdvP4C4E74 widths match, skipping covered codes', () => {
    expect(isAdvpMathSymbolFont('FGDFEG+AdvP4C4E74')).toBe(true);
    expect(isAdvpMathSymbolFont('FGDFJJ+AdvP4C4E51')).toBe(false);
    const font = {
      baseFont: 'FGDFEG+AdvP4C4E74',
      differences: [1, 'C0', 'C1', 104, 'h', 'i'],
      firstChar: 1,
      widths: [770, 270],
    };
    expect(advpMathSymbolTexts(font)).toEqual([
      [1, 0x2212],
      [2, 0x00b7],
    ]);
    expect(advpMathSymbolTexts(font, (code) => code === 1)).toEqual([[2, 0x00b7]]);
  });

  it('deduplicates overwritten /Differences codes, rejects non-integer codes, and takes priority over numeric names without /ToUnicode', () => {
    // Duplicate code 1 emits one entry; overriding code 1 from C0 to 'a' skips C0 completely.
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: [1, 'C0', 1, 'C0'], firstChar: 1, widths: [770] })
    ).toEqual([[1, 0x2212]]);
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: [1, 'C0', 1, 'a'], firstChar: 1, widths: [500] })
    ).toEqual([]);
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: [1.5, 'C0'], firstChar: 1, widths: [770] })
    ).toEqual([]);

    // Without /ToUnicode, mixing C0/C1 with C33 must still emit C0->U+2212 and C1->U+00B7 instead of hijacking via numericGlyphNameTexts.
    const pdf = simpleFontPdf(
      '<< /Type /Font /Subtype /Type1 /BaseFont /FGDFEG+AdvP4C4E74 /FirstChar 1 /LastChar 3 /Widths [770 270 500] /Encoding << /Type /Encoding /Differences [1 /C0 /C1 /C33] >> >>'
    );
    const patched = withFontProgramToUnicode(pdf, assertPdfStreamsWithinLimits(pdf));
    const added = patched.subarray(pdf.length).toString('latin1');
    expect(added).toContain('<01> <2212>');
    expect(added).toContain('<02> <00B7>');
    expect(added).not.toContain('<03> <0021>');
  });

  it('fails closed on mismatched widths, wrong font name, or oversized /Differences', () => {
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: [1, 'C0', 'C1'], firstChar: 1, widths: [500, 270] })
    ).toEqual([]);
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: [1, 'C0'], firstChar: 1, widths: [Number.NaN] })
    ).toEqual([]);
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFJJ+AdvP4C4E51', differences: [1, 'C0'], firstChar: 1, widths: [770] })
    ).toEqual([]);
    const hostileDiffs = Array.from({ length: 4097 }, () => 'C0');
    expect(
      advpMathSymbolTexts({ baseFont: 'FGDFEG+AdvP4C4E74', differences: hostileDiffs, firstChar: 0, widths: [770] })
    ).toEqual([]);
  });
});

describe('amsSymbolTexts (the black square of the AMS Symbols A fonts)', () => {
  const msam = { baseFont: 'DUGPCC+MSAM10', differences: null, firstChar: 4, widths: [777.8, 777.8, 777.8] };

  it('reads slot 4 of an MSAM font as the black square, which `squaresolid` names and no glyph list maps', () => {
    expect(amsSymbolTexts(msam)).toEqual([[4, 0x25a0]]);
    expect(amsSymbolTexts({ ...msam, baseFont: 'MSAM7', firstChar: 0, widths: [0, 0, 0, 0, 889] })).toEqual([[4, 0x25a0]]);
  });

  it('reads no other slot, no other font, and a slot that the widths do not list', () => {
    expect(amsSymbolTexts({ ...msam, baseFont: 'DUGPCC+MSBM10' })).toEqual([]);
    expect(amsSymbolTexts({ ...msam, baseFont: 'MSAM10X' })).toEqual([]);
    expect(amsSymbolTexts({ ...msam, firstChar: 5 })).toEqual([]);
    expect(amsSymbolTexts({ ...msam, widths: null })).toEqual([]);
    expect(amsSymbolTexts({ ...msam, firstChar: 0, widths: [0, 0, 0, 0, 0] })).toEqual([]);
  });

  it('is skipped for the code that the own map already covers', () => {
    expect(amsSymbolTexts(msam, (code) => code === 4)).toEqual([]);
  });
});

describe('psowstdutchQuoteTexts (the opening double quote of the PSOwstdutch fonts)', () => {
  // govdocs1-001299.pdf: C0127 at code 1 and quotedbl at code 34 are the two quotes of "reserve", 444 wide in the italic and 468 in the roman.
  const widthsOf = (quote: number): number[] => Array.from({ length: 34 }, (_, index) => (index === 0 || index === 33 ? quote : 0));
  const italic = { baseFont: 'KGJDEH+PSOwstdutchi', differences: [1, 'C0127', 34, 'quotedbl'], firstChar: 1, widths: widthsOf(444) };

  it('reads C0127 as the left double quotation mark when it is as wide as the quotedbl of the font', () => {
    expect(psowstdutchQuoteTexts(italic)).toEqual([[1, 0x201c]]);
    expect(psowstdutchQuoteTexts({ ...italic, baseFont: 'KGJEAK+PSOwstdutch', widths: widthsOf(468) })).toEqual([[1, 0x201c]]);
  });

  it('reads nothing for a width that differs, no quotedbl, a name that is not C0127, another font, or a code the own map covers', () => {
    expect(psowstdutchQuoteTexts({ ...italic, widths: widthsOf(444).map((width, index) => (index === 33 ? 500 : width)) })).toEqual([]);
    expect(psowstdutchQuoteTexts({ ...italic, differences: [1, 'C0127'] })).toEqual([]);
    expect(psowstdutchQuoteTexts({ ...italic, differences: [1, 'C0128', 34, 'quotedbl'] })).toEqual([]);
    expect(psowstdutchQuoteTexts({ ...italic, baseFont: 'KGJDEH+PSOwstdutchX' })).toEqual([]);
    expect(psowstdutchQuoteTexts(italic, (code) => code === 1)).toEqual([]);
  });
});

describe('type3GlyphTexts typographic punctuation names', () => {
  it('maps leaderdot, thindash, thrqtrEMdash, and emlowln even with fewer than 4 character names', () => {
    expect(
      type3GlyphTexts(
        { subtype: 'Type3', differences: [0, 'thindash', 'thrqtrEMdash', 3, 'leaderdot'], widths: [32, 100, 0, 50] },
        (code) => code === 2
      )
    ).toEqual([
      [0, '-'],
      [1, '\u2014'],
      [3, '.'],
    ]);
    expect(type3GlyphTexts({ subtype: 'Type3', differences: [0, 'emlowln'], widths: [100] })).toEqual([[0, '_']]);
  });

  it('rejects typographic names in non-Type3 fonts and keeps single-character figure glyphs unmapped below threshold', () => {
    expect(type3GlyphTexts({ subtype: 'Type1', differences: [0, 'leaderdot'], widths: [50] })).toEqual([]);
    expect(type3GlyphTexts({ subtype: 'Type3', differences: [0, ','], widths: [50] })).toEqual([]);
  });
});

describe('OpenSymbol positioned math accents and StarBats bullets', () => {
  it('maps verified StarBats bullets and exposes combining accents separately from standalone character lookup', () => {
    expect(mapOpenSymbolCharacter('EAAAAA+OpenSymbol', 0xe00a)).toBe('▪');
    expect(mapOpenSymbolCharacter('EAAAAA+OpenSymbol', 0xe00c)).toBe('◆');
    expect(mapOpenSymbolAccent('DAAAAA+OpenSymbol', 0xe091)).toBe('\u0302');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe092)).toBe('\u030c');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe093)).toBe('\u0306');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe094)).toBe('\u0301');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe095)).toBe('\u0300');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe096)).toBe('\u0303');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe097)).toBe('\u0304');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe098)).toBe('\u20d7');
    expect(mapOpenSymbolAccent('OpenSymbol', 0xe09b)).toBe('\u20db');
    expect(mapOpenSymbolAccent('Arial', 0xe091)).toBeUndefined();
  });

  it('attaches positioned OpenSymbol over-accents to overlapping base letters, resyncs operator colours, and preserves multi-accent order', async () => {
    const ops = { showText: 1, setFillRGBColor: 2 };
    const page = fakePage(
      { fOpen: { name: 'DAAAAA+OpenSymbol', type: 'TrueType' }, fText: { name: 'GAAAAA+TimesNewRomanPS-ItalicMT', type: 'TrueType' } },
      {
        fnArray: [ops.setFillRGBColor, ops.showText, ops.showText, ops.showText, ops.showText],
        argsArray: [['#800080'], [[{ unicode: '\uE091' }]], [[{ unicode: 's' }, { unicode: ' ' }]], [[{ unicode: '\uE091' }]], [[{ unicode: 'σ' }]]],
      }
    );
    const content = {
      items: [
        { str: '\uE091', dir: 'ltr', transform: [24, 0, 0, 24, 182, 497.5], width: 7.9, height: 24, fontName: 'fOpen' },
        { str: 's ', dir: 'ltr', transform: [24, 0, 0, 24, 182.1, 497.5], width: 17.2, height: 24, fontName: 'fText' },
        { str: '\uE091', dir: 'ltr', transform: [24, 0, 0, 24, 283.5, 426.9], width: 7.9, height: 24, fontName: 'fOpen' },
        { str: '\uE0C8', dir: 'ltr', transform: [24, 0, 0, 24, 279, 426.2], width: 15.6, height: 24, fontName: 'fOpen' },
      ],
      styles: {},
    };
    const result = await readPageContent(ops, page, content, 1, new FontTable(), { readOperators: true, imageExtractor: null, unmappedMark: '', colour: true });
    expect(result.unmappedGlyphs).toBe(0);
    expect(result.items.map((item) => item.text)).toEqual(['s\u0302 ', 'σ\u0302']);
    expect(result.items[0].colors).toEqual([{ end: 3, color: 0x800080 }]);

    // Two distinct accents (bar then hat) over one letter attach in emission order (s\u0304\u0302).
    const ordered = await readPageContent(
      {},
      page,
      {
        items: [
          { str: '\uE097', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 8, height: 20, fontName: 'fOpen' },
          { str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 8, height: 20, fontName: 'fOpen' },
          { str: 's', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 10, height: 20, fontName: 'fText' },
        ],
        styles: {},
      },
      1,
      new FontTable(),
      { readOperators: false, imageExtractor: null, unmappedMark: '' }
    );
    expect(ordered.unmappedGlyphs).toBe(0);
    expect(ordered.items[0].text).toBe('s\u0304\u0302');
  });

  it('fails closed for non-overlapping accents, non-letter bases, infinite-scale transforms, annotation boundaries, stacking cap, and page character cap', async () => {
    const page = fakePage({ fOpen: { name: 'OpenSymbol', type: 'TrueType' }, fText: { name: 'Times', type: 'TrueType' } });
    // Far-away accent, accent over digit, overflowed infinite-scale transform, and cross-layer page->annotation accent all stay unmapped.
    const unattached = await readPageContent(
      {},
      page,
      {
        items: [
          { str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 8, height: 20, fontName: 'fOpen' },
          { str: 's', dir: 'ltr', transform: [20, 0, 0, 20, 250, 500], width: 10, height: 20, fontName: 'fText' },
          { str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 300, 500], width: 8, height: 20, fontName: 'fOpen' },
          { str: '7', dir: 'ltr', transform: [20, 0, 0, 20, 300, 500], width: 10, height: 20, fontName: 'fText' },
          { str: '\uE091', dir: 'ltr', transform: [1e308, 1e308, 0, 20, 0, 0], width: 8, height: 20, fontName: 'fOpen' },
          { str: 'far', dir: 'ltr', transform: [20, 0, 0, 20, 450, 100], width: 30, height: 20, fontName: 'fText' },
          { str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 500, 500], width: 8, height: 20, fontName: 'fOpen' },
          { str: 'note', dir: 'ltr', transform: [20, 0, 0, 20, 500, 500], width: 30, height: 20, fontName: 'fText', annotation: true },
        ],
        styles: {},
      },
      1,
      new FontTable(),
      { readOperators: false, imageExtractor: null, unmappedMark: '' }
    );
    expect(unattached.unmappedGlyphs).toBe(4);
    expect(unattached.items.map((item) => item.text)).toEqual(['s', '7', 'far', 'note']);

    // Hostile stacking of 10 identical accents over a single letter caps at 4 attached and counts 6 unmapped.
    const stackedItems = [
      ...Array.from({ length: 10 }, () => ({ str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 8, height: 20, fontName: 'fOpen' })),
      { str: 'x', dir: 'ltr', transform: [20, 0, 0, 20, 100, 500], width: 10, height: 20, fontName: 'fText' },
    ];
    const stacked = await readPageContent({}, page, { items: stackedItems, styles: {} }, 1, new FontTable(), {
      readOperators: false,
      imageExtractor: null,
      unmappedMark: '',
    });
    expect(stacked.items[0].text).toBe(`x${'\u0302'.repeat(4)}`);
    expect(stacked.unmappedGlyphs).toBe(6);

    // Exceeding PDF_TEXT_MAX_CHARS_PER_PAGE via attached accent throws PdfTextGeometryError.
    const fullChunk = 'a'.repeat(4000);
    const chunkCount = Math.floor(PDF_TEXT_MAX_CHARS_PER_PAGE / 4000);
    const remainder = PDF_TEXT_MAX_CHARS_PER_PAGE - chunkCount * 4000;
    const fillerItems = Array.from({ length: chunkCount }, (_, i) => ({
      str: fullChunk,
      dir: 'ltr',
      transform: [10, 0, 0, 10, 50, 700 - i * 12],
      width: 400,
      height: 10,
      fontName: 'fText',
    }));
    if (remainder > 1) {
      fillerItems.push({ str: 'a'.repeat(remainder - 1), dir: 'ltr', transform: [10, 0, 0, 10, 50, 100], width: 400, height: 10, fontName: 'fText' });
    }
    const overflowItems = [
      ...fillerItems,
      { str: '\uE091', dir: 'ltr', transform: [20, 0, 0, 20, 100, 50], width: 8, height: 20, fontName: 'fOpen' },
      { str: 's', dir: 'ltr', transform: [20, 0, 0, 20, 100, 50], width: 10, height: 20, fontName: 'fText' },
    ];
    await expect(
      readPageContent({}, page, { items: overflowItems, styles: {} }, 1, new FontTable(), {
        readOperators: false,
        imageExtractor: null,
        unmappedMark: '',
      })
    ).rejects.toThrow(PdfTextGeometryError);
  });
});

describe('linePitch resistance to stacked math fractions and delimiters', () => {
  it('measures double-spaced prose pitch even when stacked fraction fragments sit at 0.67 em', () => {
    const lines: LayoutLine[] = [
      layoutLine('First line of a double-spaced scientific manuscript paragraph.', 100, 72, 540),
      layoutLine('Second line of the same double-spaced paragraph continues here.', 120, 72, 540),
      layoutLine('Third line of the paragraph introduces a displayed formula:', 140, 72, 540),
      layoutLine('4', 153, 280, 286),
      layoutLine('Ap = dz0', 159.7, 240, 290),
      layoutLine('3', 166.6, 280, 286),
      layoutLine('Fourth prose line resumes double-spaced body leading below.', 196, 72, 540),
      layoutLine('Fifth prose line confirms the measured leading stays at 20 pt.', 216, 72, 540),
    ];
    expect(linePitch(lines)).toBe(20);
  });
});
