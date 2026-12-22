import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureCached } from '../bench/realworld/fetch';
import { readManifest } from '../bench/realworld/manifest';
import { extractPdfDocument, readPdfDocument } from '../src/lib/conversions/pdf-text-document';
import { extractTextWithExternalPdftotext } from './helpers/differential-oracle';
import { requireRealworldSample } from './helpers/realworld-sample';
import { isStrictMode, skipWithoutTools } from './helpers/strict-skip';

/**
 * Glyphs that pdf.js gives no Unicode value for, read from the real files of the public-domain corpus
 * (bench/realworld/manifest.json), fetched and digest-checked as the nightly corpus run does. The expected stretches are
 * what the pages show (the files were read in a viewer): the "SECTION 2" heading and the first sentence of
 * govdocs1-001389.pdf, whose CG Times glyph numbers pdf.js reads as `5'%6+10` and `6JG VCDNGU`; the units and relations
 * of the two papers whose MathematicalPi glyphs have catalogue names (`H9262` is the mu of "10.8 um"); the punctuation of a
 * dvips bitmap font whose glyphs are named `/.`, `/,` and `/(`.
 */

const CACHE_DIR = path.join(os.homedir(), '.cache', 'easyconvert-realworld');
const TIMEOUT_MS = 300_000;
/** Share of the digits and marks Poppler reads that the reader's text must hold (it holds 0.95 to 1.01 of each of them). */
const MIN_SHARE = 0.9;

const toolsMissing = skipWithoutTools('pdftotext');

async function corpusFile(id: string): Promise<Buffer | null> {
  const entry = readManifest().files.find((file) => file.id === id);
  if (!entry) throw new Error(`${id} is not in the corpus manifest`);
  try {
    return fs.readFileSync(await ensureCached(entry, CACHE_DIR));
  } catch (error) {
    // Offline: CI (ORACLE_STRICT_MODE=1) must fail by name; a developer machine skips.
    if (isStrictMode()) throw error;
    return null;
  }
}

/**
 * How often each of the digits and marks that this font's glyphs name occurs in `text` (leaving out `[`, which Poppler's
 * reader drops while EasyConvert now keeps it alongside `]`, `,`, `1`, and `4`).
 */
function countOf(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const character of text.match(/[0-9.,()\]]/g) ?? []) counts.set(character, (counts.get(character) ?? 0) + 1);
  return counts;
}

const DOCUMENTS: ReadonlyArray<{ id: string; expected: readonly RegExp[]; unmappedAtMost: number }> = [
  {
    id: 'govdocs1-001389.pdf',
    expected: [/^SECTION 2$/m, /The tables in this section summarize fiscal information of the federal government/, /AGENCY OBLIGATIONS FOR METEOROLOGICAL OPERATIONS/],
    unmappedAtMost: 0,
  },
  { id: 'govdocs1-000839.pdf', expected: [/time-domain \(FDTD\) program/, /0\.55 and 10\.8 μm/, /∫/, /⋅/], unmappedAtMost: 0 },
  { id: 'govdocs1-004161.pdf', expected: [/0\.10 ± 0\.04 m Pa−1 with/, /highly correlated, ρ = 0\.7 in the observations/, /\|/], unmappedAtMost: 0 },
  {
    id: 'govdocs1-004647.pdf',
    expected: [
      /Y\. Papaphilipp ?ou, C\. Gardner, R\. Lambiase, Y\.Y\. Lee, I\. Marneris and J\. Wei/,
      /March 21, 2001/,
      /Preliminary Change Request for the Low-field/,
      /and finally 1\.3GeV compatible/,
      /248m ring \[3 ?\], complementary studies/,
    ],
    unmappedAtMost: 25,
  },
  {
    id: 'govdocs1-002166.pdf',
    expected: [/K's\s+and Σ's/, /\(Σ-,Σ0,Σ\+\)/, /0\s*⩽\s*λ\s*⩽\s*1/, /The result still has poles in\s+ε!/, /2\s+s\u0302/, /σ\u0302/],
    unmappedAtMost: 0,
  },
  {
    id: 'govdocs1-000816.pdf',
    expected: [/NAICS Subsector 324—Petroleum and Coal Products Manufacturing/, /Jet fuel, naphtha-type/, /blending agents\.{5,}/],
    unmappedAtMost: 0,
  },
  {
    id: 'govdocs1-001313.pdf',
    expected: [/−82\.55/, /photons·m/],
    unmappedAtMost: 0,
  },
  {
    id: 'govdocs1-000826.pdf',
    expected: [/❑\s+Day\/Night Cycles/],
    unmappedAtMost: 0,
  },
  {
    id: 'govdocs1-002193.pdf',
    expected: [/◆\s+Large radius CTC/, /▪\s+Dilepton/],
    unmappedAtMost: 0,
  },
  // The end-of-proof square of an `MSAM10` subset (slot 4, `squaresolid`) ends each proof of the German topology notes; the 7 glyphs left out
  // are the line pieces of `LINE10` and the arrow tips of `XYATIP`/`XYBTIP`, which draw no text.
  { id: 'pdf-pypdf-geotopo.pdf', expected: [/Komplement offener Mengen abgeschlossen\. ■/, /x = y ■/], unmappedAtMost: 7 },
  // `C0127` of `PSOwstdutch`/`PSOwstdutchi` is the opening double quote that precedes every closing one: the page draws “reserve” and the font's
  // own map reads the closing glyph (quotedbl) as the plain quotation mark.
  { id: 'govdocs1-001299.pdf', expected: [/production of a “reserve"/, /fields \(“blocks"\)/, /single “minimum management unit"/], unmappedAtMost: 0 },
  // The small capitals `Asmall` to `Zsmall` (U+F761 to U+F77A) of a Type 1 font read as the lowercase letters of their keys: the headings of
  // govdocs1-001309 are set letterspaced in `ImprintCUPSmallCaps`, the title of govdocs1-000163 is "S" and "P" followed by small capitals.
  { id: 'govdocs1-001309.pdf', expected: [/^s u m m a r y$/m, /^i n t r o d u c t i o n$/m, /M\. H\. W O L F E# a n d P\. J\. H A N S O N/], unmappedAtMost: 0 },
  { id: 'govdocs1-000163.pdf', expected: [/Stakeholder Participation/, /I n t r o d u c t i o n t o/], unmappedAtMost: 0 },
];

describe('glyphs without a Unicode value in real corpus files', () => {
  for (const { id, expected, unmappedAtMost } of DOCUMENTS) {
    it(
      `${id}: reads the text the page shows and leaves out few glyphs`,
      async (ctx) => {
        const pdf = await corpusFile(id);
        // skip-ok: corpusFile returns null only outside ORACLE_STRICT_MODE; under strict mode it throws.
        if (!pdf) return ctx.skip();
        const document = await extractPdfDocument(pdf);
        for (const stretch of expected) expect(document.text).toMatch(stretch);
        const unmapped = document.pages.reduce((total, page) => total + page.unmappedGlyphs, 0);
        expect(unmapped).toBeLessThanOrEqual(unmappedAtMost);
      },
      TIMEOUT_MS
    );
  }

  it.skipIf(toolsMissing)(
    'govdocs1-004647.pdf: holds the digits and punctuation Poppler reads',
    async (ctx) => {
      const pdf = await corpusFile('govdocs1-004647.pdf');
      // skip-ok: corpusFile returns null only outside ORACLE_STRICT_MODE; under strict mode it throws.
      if (!pdf) return ctx.skip();
      const ours = countOf((await extractPdfDocument(pdf)).text);
      const reference = countOf(extractTextWithExternalPdftotext(pdf) ?? '');
      // The words themselves are not compared: the bitmap font's spacing splits some of them ("p owering") in both readers.
      for (const [character, count] of reference) expect({ character, ours: ours.get(character) ?? 0 }).toEqual({ character, ours: expect.toSatisfy((n: number) => n >= count * MIN_SHARE) });
    },
    TIMEOUT_MS
  );

  it(
    'govdocs1-000314.pdf: repairs Univers-CondensedBold C0 control-code page digits 138..143 with zero unmapped glyphs',
    async (ctx) => {
      const pdf = await corpusFile('govdocs1-000314.pdf');
      // skip-ok: corpusFile returns null only outside ORACLE_STRICT_MODE; under strict mode it throws.
      if (!pdf) return ctx.skip();
      const { extracted } = await readPdfDocument(pdf, { onUnmapped: 'omit' });
      expect(extracted.pages.reduce((total, page) => total + page.unmappedGlyphs, 0)).toBe(0);
      for (const [pageNumber, expectedPageNumber] of [
        [2, '138'],
        [3, '139'],
        [4, '140'],
        [5, '141'],
        [6, '142'],
        [7, '143'],
      ] as const) {
        const pageItems = extracted.pages.find((entry) => entry.pageNumber === pageNumber)?.items.map((item) => item.text).join('') ?? '';
        expect(pageItems).toContain(expectedPageNumber);
      }
    },
    TIMEOUT_MS
  );

  it(
    'govdocs1-001494.pdf and govdocs1-004507.pdf: routes sequential a<n> Type 3 bitmap pages to OCR when OCR is on',
    async (ctx) => {
      const bitmapPdf = await corpusFile('govdocs1-001494.pdf');
      const mixedPdf = await corpusFile('govdocs1-004507.pdf');
      // skip-ok: corpusFile returns null only outside ORACLE_STRICT_MODE; under strict mode it throws.
      if (!bitmapPdf || !mixedPdf) return ctx.skip();

      const bitmapRead = await readPdfDocument(bitmapPdf, { densityThreshold: 15, onUnmapped: 'omit' });
      expect(bitmapRead.analyses.every((analysis) => !analysis.hasTextLayer)).toBe(true);
      expect(bitmapRead.extracted.unmappedPages).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));

      const mixedRead = await readPdfDocument(mixedPdf, { densityThreshold: 15, onUnmapped: 'omit' });
      expect(mixedRead.extracted.unmappedPages).toEqual([10, 11]);
      expect(mixedRead.analyses.filter((analysis) => !analysis.hasTextLayer).map((analysis) => analysis.pageNumber)).toEqual([10, 11]);
    },
    TIMEOUT_MS
  );

  it(
    'govdocs1-000346.pdf: the unnamed display-face heading stays out while the body is read',
    async (ctx) => {
      const pdf = await corpusFile('govdocs1-000346.pdf');
      // skip-ok: corpusFile returns null only outside ORACLE_STRICT_MODE; under strict mode it throws.
      if (!pdf) return ctx.skip();
      const document = await extractPdfDocument(pdf);
      expect(document.pages.reduce((total, page) => total + page.unmappedGlyphs, 0)).toBe(232);
      expect(document.text).toContain('Inigo Varguez Felix');
      expect(document.text).not.toContain('Significant Arrest');
    },
    TIMEOUT_MS
  );

  it(
    'cc-0400651.pdf and govdocs1-000159.pdf: confirms proprietary PUA glyphs stay unmapped',
    async (ctx) => {
      const { bytes: msPmincho } = await requireRealworldSample(ctx, 'cc-0400651.pdf');
      const { bytes: tnrDot } = await requireRealworldSample(ctx, 'govdocs1-000159.pdf');

      const readMs = await readPdfDocument(msPmincho, { onUnmapped: 'omit' });
      expect(readMs.extracted.pages[0]?.unmappedGlyphs).toBe(22);

      const readDot = await readPdfDocument(tnrDot, { onUnmapped: 'omit', select: { page: 47 } });
      expect(readDot.extracted.pages[0]?.unmappedGlyphs).toBe(2);
    },
    TIMEOUT_MS
  );
});
