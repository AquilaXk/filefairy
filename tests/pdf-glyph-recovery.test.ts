import { describe, expect, it } from 'vitest';
import { hasUnmappedGlyphs, recoverUnmappedGlyphs, type RecoverableFont } from '../src/lib/conversions/pdf-glyph-recovery';

/**
 * Glyphs pdfjs gives no Unicode value for: read from the names of the font's encoding or the tables of a symbol font,
 * or left out and counted. The expected characters come from the Adobe Glyph List and from the Adobe Symbol encoding
 * (the Greek letter alpha is the glyph at code 0x61 of Symbol), not from the code under test.
 */

const names = (entries: Record<number, string>): string[] => {
  const list: string[] = [];
  for (const [code, name] of Object.entries(entries)) list[Number(code)] = name;
  return list;
};

describe('which characters stand for a glyph without a Unicode value', () => {
  it('flags control codes, the replacement character and private-use characters, and nothing else', () => {
    for (const text of ['\u0001', '\u001f', '\u007f', '\ufffd', '\ue000', '\uf8ff', '\u{f0000}', '\u{10fffd}']) expect(hasUnmappedGlyphs(text), JSON.stringify(text)).toBe(true);
    for (const text of ['A', ' ', '\t', '\n', '\r', 'é', '日本', '\u00a0', '\u2028', 'ﬁ', '\u{1f600}', '\u{20000}', '\u{1d400}']) expect(hasUnmappedGlyphs(text), JSON.stringify(text)).toBe(false);
  });
});

describe('a glyph that has a name in the encoding of a simple font', () => {
  const font: RecoverableFont = { name: 'ABCDEF+Garamond', differences: names({ 1: 'f_f_i', 2: 's_s', 3: 'fi', 4: 'uni20AC', 5: 'ornamentone' }), defaultEncoding: names({ 6: 'germandbls' }) };

  it('is read through the Adobe Glyph List rules', () => {
    expect(recoverUnmappedGlyphs('o\u0001ce \u0002 \u0003 \u0004 \u0006', font)).toEqual({ text: 'office ss fi € ß', unmapped: 0 });
  });

  it('is left out and counted when its name maps to nothing, or when the font has no such name', () => {
    expect(recoverUnmappedGlyphs('a\u0005b\u0007c�d', font)).toEqual({ text: 'abcd', unmapped: 3 });
  });

  it('is left out for a composite font, whose codes are not glyph names, and when no font is known', () => {
    expect(recoverUnmappedGlyphs('a\u0001b', { ...font, composite: true })).toEqual({ text: 'ab', unmapped: 1 });
    expect(recoverUnmappedGlyphs('a\u0001b', null)).toEqual({ text: 'ab', unmapped: 1 });
  });

  it('keeps the characters that already have text untouched', () => {
    expect(recoverUnmappedGlyphs('Ünïcode 日本 \u0001', font)).toEqual({ text: 'Ünïcode 日本 ffi', unmapped: 0 });
  });
});

describe('names that mean something else in a bitmap font and in Zapf Dingbats', () => {
  it('reads a1 to a206 only in a Zapf Dingbats font', () => {
    const differences = names({ 1: 'a1' });
    expect(recoverUnmappedGlyphs('\u0001', { name: 'Type3', differences })).toEqual({ text: '', unmapped: 1 });
    expect(recoverUnmappedGlyphs('\u0001', { name: 'ZapfDingbats', differences })).toEqual({ text: '✁', unmapped: 0 });
  });
});

describe('private-use characters', () => {
  it('are read from the table of a symbol font and left out for any other font', () => {
    expect(recoverUnmappedGlyphs('', { name: 'ABCDEF+Symbol' })).toEqual({ text: 'α', unmapped: 0 });
    expect(recoverUnmappedGlyphs('', { name: 'Arial' })).toEqual({ text: '', unmapped: 1 });
    expect(recoverUnmappedGlyphs('\uF701\uF0FF', { name: 'cmex10' })).toEqual({ text: '', unmapped: 2 });
  });

  it('are read as the character pdf.js draws them as when the Adobe set gives one, in any font', () => {
    // The pieces of the big parenthesis, brace and bracket of Symbol and CMEX10, and the serif and sans signs.
    expect(recoverUnmappedGlyphs('', { name: 'CMEX10', type: 'Type1' })).toEqual({ text: '⎛⎜⎝', unmapped: 0 });
    expect(recoverUnmappedGlyphs('', { name: 'ABCDEF+Symbol' })).toEqual({ text: '⎧⎨⎩', unmapped: 0 });
    expect(recoverUnmappedGlyphs('', { name: 'cmex10', composite: true })).toEqual({ text: '©®™', unmapped: 0 });
    expect(recoverUnmappedGlyphs('', { name: 'cmex10' })).toEqual({ text: '⎪', unmapped: 0 });
  });

  it('keep the symbol font table first, and leave out the Adobe private-use characters pdf.js has no character for', () => {
    expect(recoverUnmappedGlyphs('', { name: 'Symbol' }).text).toBe('α');
    expect(recoverUnmappedGlyphs('\uF701\uF760\uF8FF', { name: 'CMEX10' })).toEqual({ text: '', unmapped: 3 });
  });

  it('are read from the name of the code when a font names the glyph by an Adobe private-use name', () => {
    const font: RecoverableFont = { name: 'Helvetica', differences: names({ 1: 'parenlefttp', 2: 'copyrightserif', 3: 'AEsmall' }) };
    expect(recoverUnmappedGlyphs('\u0001\u0002\u0003', font)).toEqual({ text: '⎛©', unmapped: 1 });
  });
});

describe('the small capitals of the Adobe private-use area', () => {
  // `Asmall` to `Zsmall` are U+F761 to U+F77A: the Adobe Glyph List puts each at U+F700 plus the code of the lowercase letter whose key draws it.
  const small = (letters: string): string => [...letters].map((letter) => String.fromCodePoint(0xf700 + letter.charCodeAt(0))).join('');

  it('read as the lowercase letters of the keys that draw them, in a font of any kind', () => {
    expect(recoverUnmappedGlyphs(small('summary'), { name: 'JAFFKD+ImprintCUPSmallCaps', type: 'Type1' })).toEqual({ text: 'summary', unmapped: 0 });
    expect(recoverUnmappedGlyphs(small('az'), { name: 'ABCDEF+Garamond' })).toEqual({ text: 'az', unmapped: 0 });
  });

  it('read by the name of the code when the font writes the glyph as `Asmall`', () => {
    const font: RecoverableFont = { name: 'YSGFLB+AGaramondPro-Semibold', type: 'Type1', differences: names({ 18: 'Psmall', 19: 'Lsmall' }) };
    expect(recoverUnmappedGlyphs('\u0012\u0013', font)).toEqual({ text: 'pl', unmapped: 0 });
  });

  it('leave out the characters next to them: U+F760 and U+F77B, and the small capital AE that has no lowercase letter of its own', () => {
    expect(recoverUnmappedGlyphs('\uF760\uF77B\uF7E6', { name: 'ABCDEF+Garamond' })).toEqual({ text: '', unmapped: 3 });
  });
});

describe('a Type 3 font whose glyphs are named by the characters they draw', () => {
  // The bitmap fonts of govdocs1-004647.pdf (dvips through Ghostscript): `/.`, `/,`, `/2`, `/(` beside `/a` to `/z`.
  const text: RecoverableFont = { name: 'Type3', type: 'Type3', differences: names({ 1: '.', 2: ',', 3: '(', 4: '2', 5: ')', 97: 'a', 98: 'b' }) };

  it('reads each name as its character', () => {
    expect(recoverUnmappedGlyphs('\u0001\u0002\u0003\u0004\u0005', text)).toEqual({ text: '.,(2)', unmapped: 0 });
  });

  it('reads no name as a character in a font that names few glyphs so (a figure draws one glyph over and over)', () => {
    const figure: RecoverableFont = { name: 'Type3', type: 'Type3', differences: names({ 0: ',' }) };
    expect(recoverUnmappedGlyphs('\u0000\u0000', figure)).toEqual({ text: '', unmapped: 2 });
    const few: RecoverableFont = { name: 'Type3', type: 'Type3', differences: names({ 1: '.', 2: ',', 3: '(' }) };
    expect(recoverUnmappedGlyphs('\u0001', few)).toEqual({ text: '', unmapped: 1 });
  });

  it('reads no name as a character in a font that is not Type 3, and leaves out names of several characters and control characters', () => {
    expect(recoverUnmappedGlyphs('\u0001', { ...text, type: 'Type1' })).toEqual({ text: '', unmapped: 1 });
    const odd: RecoverableFont = { ...text, differences: names({ 1: 'leaderdot', 2: '\f', 3: '\u000b', 4: '.', 5: ',', 6: '(', 7: ')' }) };
    expect(recoverUnmappedGlyphs('\u0001\u0002\u0003\u0004', odd)).toEqual({ text: '.', unmapped: 3 });
  });
});
