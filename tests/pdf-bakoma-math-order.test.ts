import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions/index';
import { CMMI10_NAMES, CMMI10_WIDTHS, CMSY10_NAMES, CMSY10_WIDTHS } from '../src/lib/conversions/pdf-bakoma-glyph-order';
import { symbolOrderTexts } from '../src/lib/conversions/pdf-text-symbol-order';
import { requireRealworldSample } from './helpers/realworld-sample';
import { syntheticSfnt } from './helpers/synthetic-sfnt';

/**
 * The glyph order of the BaKoMa `cmmi10` and `cmsy10` fonts (pdf-bakoma-glyph-order.ts), which the TrueType subsets of a
 * TeX document written through Word or Distiller keep: their CIDs are the glyph ids of the BaKoMa fonts, they carry no `cmap`
 * and no `post`, and their /ToUnicode map lists only some of the glyphs (govdocs1-002384.pdf: 12 of the 134 of `cmmi10`).
 */

const noWidths = (): Map<number, number> => new Map();
const sum = (names: readonly string[], widths: readonly number[]): string => createHash('sha256').update(JSON.stringify([names, widths])).digest('hex');
const scaled = (widths: readonly number[], factor: number): number[] => widths.map((width) => Math.round(width * factor));
const entriesOf = (name: string, widths: readonly number[], cidWidths = noWidths): Map<number, number> => new Map(symbolOrderTexts(name, syntheticSfnt(widths), cidWidths, true));

describe('the glyph order tables of the BaKoMa cmmi10 and cmsy10 fonts', () => {
  it('hold one name and one width for each of the 134 and 133 glyphs of the fonts they were read from', () => {
    expect(CMMI10_NAMES).toHaveLength(134);
    expect(CMMI10_WIDTHS).toHaveLength(134);
    expect(CMSY10_NAMES).toHaveLength(133);
    expect(CMSY10_WIDTHS).toHaveLength(133);
  });

  it('are the tables as read, unchanged (digest of the names and widths)', () => {
    expect(sum(CMMI10_NAMES, CMMI10_WIDTHS)).toBe('b85f7c25cd38bb6b3acdb4a857d1e38a9ceaf877a1ec4b2249d0041b0d01b3d3');
    expect(sum(CMSY10_NAMES, CMSY10_WIDTHS)).toBe('f20dabe3db6152253b6db82ec9a46fb18436d0ba5263b8b6feaabefe9fcaf809');
  });

  it('name the glyphs the document shows: the greek letters of the font ToUnicode map at their glyph ids and the lunate epsilon at 54', () => {
    const at = (names: readonly string[], widths: readonly number[], gid: number): [string, number] => [names[gid], widths[gid]];
    expect(at(CMMI10_NAMES, CMMI10_WIDTHS, 13)).toEqual(['alpha', 639]);
    expect(at(CMMI10_NAMES, CMMI10_WIDTHS, 24)).toEqual(['gamma', 517]);
    expect(at(CMMI10_NAMES, CMMI10_WIDTHS, 54)).toEqual(['epsilon1', 405]);
    expect(at(CMSY10_NAMES, CMSY10_WIDTHS, 73)).toEqual(['prime', 275]);
    expect(at(CMSY10_NAMES, CMSY10_WIDTHS, 87)).toEqual(['negationslash', 0]);
  });
});

describe('symbolOrderTexts for the BaKoMa math fonts', () => {
  it('reads the glyph ids of a cmmi10 subset whose widths are the font widths, the lunate epsilon included', () => {
    const entries = entriesOf('KOEIEL+cmmi10', CMMI10_WIDTHS);
    expect(entries.get(13)).toBe(0x03b1);
    expect(entries.get(54)).toBe(0x03f5);
    expect(entries.get(40)).toBe(0x2202);
  });

  it('reads the glyph ids of a cmsy10 subset, and leaves out the overstriking negationslash that has no text of its own', () => {
    const entries = entriesOf('KOEHOI+cmsy10', CMSY10_WIDTHS);
    expect(entries.get(73)).toBe(0x2032);
    expect(entries.get(17)).toBe(0x2212);
    expect(entries.has(87)).toBe(false);
  });

  it('reads the other design sizes, whose widths run at 1.0 to 1.24 of the cmmi10 and cmsy10 widths', () => {
    const sevenMath = CMMI10_WIDTHS.map((width, gid) => Math.round(width * (1 + ((gid * 7) % 24) / 100)));
    expect(entriesOf('KOEIDP+cmmi7', sevenMath).get(54)).toBe(0x03f5);
    expect(entriesOf('KOEIOJ+cmsy7', scaled(CMSY10_WIDTHS, 1.15)).get(73)).toBe(0x2032);
  });

  it('refuses a font whose widths are not those of the font its name says: one glyph at twice its width, a missing glyph, another zero-width pattern', () => {
    const doubled = [...CMMI10_WIDTHS];
    doubled[54] *= 2;
    expect(entriesOf('KOEIEL+cmmi10', doubled).size).toBe(0);
    expect(entriesOf('KOEIEL+cmmi10', CMMI10_WIDTHS.slice(0, 133)).size).toBe(0);
    const zeroed = [...CMMI10_WIDTHS];
    zeroed[54] = 0;
    expect(entriesOf('KOEIEL+cmmi10', zeroed).size).toBe(0);
    expect(entriesOf('KOEIEL+cmmi10', CMSY10_WIDTHS.concat([500])).size).toBe(0);
  });

  it('refuses a /W width that is not the width of the subset, and a font that is neither cmmi nor cmsy', () => {
    expect(entriesOf('KOEIEL+cmmi10', CMMI10_WIDTHS, () => new Map([[54, 700]])).size).toBe(0);
    expect(entriesOf('KOEIEL+cmmi10', CMMI10_WIDTHS, () => new Map([[54, 404]])).get(54)).toBe(0x03f5);
    expect(entriesOf('KOEIEL+cmr10', CMMI10_WIDTHS).size).toBe(0);
  });
});

describe('a real file of TeX fonts in Word subsets', () => {
  it('reads the lunate epsilon of cmmi10 that the ToUnicode map lacks, where it printed nothing', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'govdocs1-002384.pdf');
    const text = (await convertFile(bytes, 'pdf', 'txt', {}, 'govdocs1-002384.pdf')).buffer.toString('utf8');
    expect(text).toMatch(/^ϵ\t=\tratio of feed to chip width$/m);
    expect(text).toMatch(/0 < ϵ < 1/);
  });
});
