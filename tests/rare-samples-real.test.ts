import path from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { readManifest } from '../bench/realworld/manifest';
import { convertFile } from '../src/lib/conversions';
import { assertReadableDwg, identifyDwgVersion } from '../src/lib/conversions/cad-dwg';
import { decodeDocxSymbolCode, mapDocxRunSymbolText } from '../src/lib/conversions/docx-styles';
import { extractTextFromDoc, parseDocxXml } from '../src/lib/conversions/office';
import { readSketch, sketchToSvg } from '../src/lib/conversions/sketch';
import { PictureBudget, prepareSketchPicture } from '../src/lib/conversions/sketch/sketch-image';
import { UnsupportedDwgVersionError } from '../src/lib/types';
import { requireRealworldSample } from './helpers/realworld-sample';

/**
 * Rare real-world samples pinned in bench/realworld/rare-samples-manifest.json and prefetched by
 * scripts/prefetch-test-samples.ts into the shared real-world corpus cache:
 *  - Pre-R13 AutoCAD DWG drawings (R10 AC1006, R11/R12 AC1009) from LibreDWG test-data, verified to fail closed
 *    with a typed 422 UnsupportedDwgVersionError instead of invoking dwg2dxf on an unsupported legacy layout.
 *  - Word binary (.doc) and OOXML (.docx) documents using Wingdings / Wingdings 2 check boxes and <w:sym>
 *    elements from LibreOffice sw/qa, verified across both docx-model.ts and the office/docx-parse.ts fallback.
 */

const MANIFEST_PATH = path.join(__dirname, '..', 'bench', 'realworld', 'rare-samples-manifest.json');
const PRIVATE_USE_RE = /[\uE000-\uF8FF]/u;
const TEST_TIMEOUT_MS = 60_000;

// Quoted manifest IDs so `npm run prefetch:test-samples` fetches every file before CI runs the suite.
const PRE_R13_DWG_CASES = [
  { id: 'dwg-r11-entities-2d.dwg', magic: 'AC1009', release: 'R11/R12' },
  { id: 'dwg-r11-aceb10.dwg', magic: 'AC1009', release: 'R11/R12' },
  { id: 'dwg-r10-entities.dwg', magic: 'AC1006', release: 'R10' },
] as const;

const WINGDINGS_DOC_ID = 'word-wingdings-checkboxes-tdf92281.doc';
const WINGDINGS_SYM_DOCX_ID = 'word-wingdings-sym-tdf103664.docx';
const WINGDINGS2_DOCX_ID = 'word-wingdings2-checkboxes-tdf171762.docx';
const QT_STANDARD_VIEWS_SK_ID = 'qt-standard-views.sk';
const QT_SHAPEDCLOCK_SK_ID = 'qt-shapedclock.sk';
const QT_PLASTIQUE_LISTVIEW_ID = 'qt-plastique-listview.png';
const QT_PLASTIQUE_TREEVIEW_ID = 'qt-plastique-treeview.png';
const QT_PLASTIQUE_TABLEVIEW_ID = 'qt-plastique-tableview.png';
const INKSCAPE_SK1_ID = 'inkscape-sk1-output.sk1';
const MMMV_NOTES_SK1_ID = 'mmmv-notes-logo.sk1';
const MMMV_NOTES_REF_SVG_ID = 'mmmv-notes-logo-sk1-ref.svg';

async function buildMinimalDocx(documentXml: string, extras?: { stylesXml?: string; numberingXml?: string }): Promise<Buffer> {
  const zip = new JSZip();
  const overrides = [
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    ...(extras?.stylesXml
      ? ['<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>']
      : []),
    ...(extras?.numberingXml
      ? ['<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>']
      : []),
  ].join('');
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      overrides +
      '</Types>'
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>'
  );
  const docRels: string[] = [];
  if (extras?.stylesXml) {
    docRels.push(
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    );
    zip.file('word/styles.xml', extras.stylesXml);
  }
  if (extras?.numberingXml) {
    docRels.push(
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
    );
    zip.file('word/numbering.xml', extras.numberingXml);
  }
  if (docRels.length > 0) {
    zip.file(
      'word/_rels/document.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${docRels.join('')}</Relationships>`
    );
  }
  zip.file('word/document.xml', documentXml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('rare samples manifest', () => {
  it('validates bench/realworld/rare-samples-manifest.json with pinned https origins, licences, sizes, and SHA-256 digests', () => {
    const manifest = readManifest(MANIFEST_PATH);
    expect(manifest.schema).toBe(1);
    expect(manifest.sources.map((s) => s.id)).toEqual([
      'libredwg-pre-r13',
      'libreoffice-sw-qa',
      'icdar-2013-table-competition-corrected',
      'qt-doc-diagrams-rare',
      'inkscape-sk1-ref',
      'mmmv-notes-sk1-editor',
    ]);
    const byId = new Map(manifest.files.map((file) => [file.id, file]));
    for (const c of PRE_R13_DWG_CASES) expect(byId.get(c.id)?.format, c.id).toBe('dwg');
    expect(byId.get(WINGDINGS_DOC_ID)?.format).toBe('doc');
    expect(byId.get(WINGDINGS_SYM_DOCX_ID)?.format).toBe('docx');
    expect(byId.get(WINGDINGS2_DOCX_ID)?.format).toBe('docx');
    expect(byId.get(QT_STANDARD_VIEWS_SK_ID)?.format).toBe('sk');
    expect(byId.get(QT_SHAPEDCLOCK_SK_ID)?.format).toBe('sk');
    expect(byId.get(QT_PLASTIQUE_LISTVIEW_ID)?.format).toBe('png');
    expect(byId.get(QT_PLASTIQUE_TREEVIEW_ID)?.format).toBe('png');
    expect(byId.get(QT_PLASTIQUE_TABLEVIEW_ID)?.format).toBe('png');
    expect(byId.get(INKSCAPE_SK1_ID)?.format).toBe('sk1');
    expect(byId.get(MMMV_NOTES_REF_SVG_ID)?.format).toBe('svg');
  });
});

describe('DOCX Wingdings check-box and symbol-font decoding', () => {
  it('decodes <w:sym> codes in F0xx, 00xx, and OpenSymbol forms while rejecting controls, surrogates, PUA without font, and out-of-range codes', () => {
    expect(decodeDocxSymbolCode('Wingdings', 0xf0fe)).toBe('\u{1F5F9}');
    expect(decodeDocxSymbolCode('Wingdings', 0x00fe)).toBe('\u{1F5F9}');
    expect(decodeDocxSymbolCode('Wingdings', 0xf0fd)).toBe('\u{1F5F7}');
    expect(decodeDocxSymbolCode('Wingdings', 0xf0fc)).toBe('\u2713');
    expect(decodeDocxSymbolCode('Wingdings', 0xf0a8)).toBe('\u{1F78E}');
    expect(decodeDocxSymbolCode('Wingdings 2', 0xf052)).toBe('\u2611');
    expect(decodeDocxSymbolCode('Wingdings 2', 0xf053)).toBe('\u2BBD');
    expect(decodeDocxSymbolCode('Wingdings', 0xf0ff)).toBe('\uFFFD');
    // OpenSymbol is a Unicode font with extra PUA slots (0xE080..0xE0DD, 0xE00A, 0xE00C): Unicode scalars stay literal.
    expect(decodeDocxSymbolCode('OpenSymbol', 0xe0b7)).toBe('\u03B1');
    expect(decodeDocxSymbolCode('OpenSymbol', 0xe00a)).toBe('\u25AA');
    expect(decodeDocxSymbolCode('OpenSymbol', 0x2022)).toBe('\u2022');
    expect(decodeDocxSymbolCode('OpenSymbol', 0x00b1)).toBe('\u00B1');
    expect(decodeDocxSymbolCode('OpenSymbol', 0xe0ff)).toBe('\uFFFD');
    // Non-symbol fonts reject controls, surrogates, raw symbol-PUA, and out-of-range values cleanly without throwing.
    expect(decodeDocxSymbolCode('Arial', 0x00a9)).toBe('\u00A9');
    expect(decodeDocxSymbolCode('Arial', 0x0000)).toBe('\uFFFD');
    expect(decodeDocxSymbolCode('Arial', 0x007f)).toBe('\uFFFD');
    expect(decodeDocxSymbolCode('Arial', 0xd800)).toBe('\uFFFD');
    expect(decodeDocxSymbolCode(undefined, 0xf0fe)).toBe('\uFFFD');
    expect(decodeDocxSymbolCode('Arial', -1)).toBe('\uFFFD');
    expect(decodeDocxSymbolCode('Arial', 0x110000)).toBe('\uFFFD');
  });

  it('maps private-use characters inside symbol-font and OpenSymbol runs while leaving plain ASCII untouched', () => {
    expect(mapDocxRunSymbolText('\uF052 ok \uF053', 'Wingdings 2')).toBe('\u2611 ok \u2BBD');
    expect(mapDocxRunSymbolText('\uF0FE done \uF0A8 todo', 'Wingdings')).toBe('\u{1F5F9} done \u{1F78E} todo');
    expect(mapDocxRunSymbolText('\uE0B7 + \uE00A', 'OpenSymbol')).toBe('\u03B1 + \u25AA');
    expect(mapDocxRunSymbolText('plain ASCII text', 'Wingdings')).toBe('plain ASCII text');
    expect(mapDocxRunSymbolText('\uF0FE', undefined)).toBe('\uF0FE');
  });

  it('converts a DOCX with Wingdings <w:sym>, inherited style, theme-font reset, and Wingdings checklist bullets cleanly', async () => {
    const stylesXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:styleId="Checklist"><w:name w:val="Checklist"/><w:rPr><w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings"/></w:rPr></w:style>' +
      '</w:styles>';
    const numberingXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="&#xF0FE;"/><w:rPr><w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings"/></w:rPr></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>' +
      '</w:numbering>';
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:sym w:font="Wingdings" w:char="F0FE"/></w:r><w:r><w:t xml:space="preserve"> Checked </w:t></w:r>' +
      '<w:r><w:sym w:font="Wingdings" w:char="00A8"/></w:r><w:r><w:t xml:space="preserve"> Unchecked </w:t></w:r>' +
      '<w:r><w:sym w:font="Wingdings" w:char="F0FD"/></w:r><w:r><w:t xml:space="preserve"> Crossed</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pStyle w:val="Checklist"/></w:pPr>' +
      '<w:r><w:t>&#xF0FC;</w:t></w:r>' +
      '<w:r><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/></w:rPr><w:t xml:space="preserve"> Reset by theme</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Bullet item</w:t></w:r></w:p>' +
      '</w:body></w:document>';
    const docx = await buildMinimalDocx(documentXml, { stylesXml, numberingXml });
    const txt = await convertFile(docx, 'docx', 'txt', {}, 'checklist.docx');
    const out = txt.buffer.toString('utf8');
    expect(out).toBe('\u{1F5F9} Checked \u{1F78E} Unchecked \u{1F5F7} Crossed\n\n\u2713 Reset by theme\n\n\u{1F5F9} Bullet item');
    expect(out).not.toMatch(PRIVATE_USE_RE);
  });

  it('decodes Wingdings <w:sym> and symbol-font runs in paragraphs and table cells on the DrawingML fallback path (office/docx-parse.ts)', async () => {
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><w:body>' +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="457200"/>' +
      '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
      '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr></wps:wsp>' +
      '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '<w:p><w:r><w:sym w:font="Wingdings" w:char="F0FE"/></w:r><w:r><w:t xml:space="preserve"> Paragraph box </w:t></w:r>' +
      '<w:r><w:rPr><w:rFonts w:ascii="Wingdings 2" w:hAnsi="Wingdings 2"/></w:rPr><w:t>&#xF052;</w:t></w:r></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:sym w:font="Wingdings" w:char="00FD"/></w:r><w:r><w:t xml:space="preserve"> Cell crossed</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:r><w:rPr><w:rFonts w:ascii="Wingdings 2" w:hAnsi="Wingdings 2"/></w:rPr><w:t>&#xF053;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
      '</w:body></w:document>';
    const docx = await buildMinimalDocx(documentXml);
    const txt = await convertFile(docx, 'docx', 'txt', {}, 'drawing-checklist.docx');
    const out = txt.buffer.toString('utf8');
    expect(out).toContain('\u{1F5F9} Paragraph box \u2611');
    expect(out).toContain('\u{1F5F7} Cell crossed');
    expect(out).toContain('\u2BBD');
    expect(out).not.toMatch(PRIVATE_USE_RE);
  });

  const WP_GREEK_REAL_DOCS = [
    { id: 'govdocs1-004581.doc', expected: ['10σ point source', '15μm', 'Hα is not rescatt'] },
    { id: 'govdocs1-001634.doc', expected: ['TGFα expression'] },
    { id: 'govdocs1-004053.doc', expected: ['several μrad', '5.5 σb from the beam', 'ηc = 78 ± 12%'] },
    { id: 'govdocs1-408271.doc', expected: ['λ\tOperating wave', 'σb(D)\tBackscattering', 'η(r)\tRadar reflectivity'] },
  ] as const;

  for (const sample of WP_GREEK_REAL_DOCS) {
    it(
      `${sample.id}: reads unaccented WP Greek symbols of the real Word documents`,
      async (ctx) => {
        const { bytes } = await requireRealworldSample(ctx, sample.id);
        const text = extractTextFromDoc(bytes);
        for (const fragment of sample.expected) expect(text).toContain(fragment);
      },
      TEST_TIMEOUT_MS
    );
  }

  it('decodes WP Greek accented letters, variants, and punctuation while failing closed on unmapped slots across both DOCX paths', async () => {
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:r><w:sym w:font="WP Greek Century" w:char="F055"/></w:r>' +
      '<w:r><w:sym w:font="WP Greek Century" w:char="0055"/></w:r>' +
      '<w:r><w:sym w:font="WP Greek Courier" w:char="F056"/></w:r>' +
      '<w:r><w:sym w:font="WP Greek Helve" w:char="F066"/></w:r>' +
      '<w:r><w:sym w:font="WP Greek Courier" w:char="F06C"/></w:r>' +
      '<w:r><w:rPr><w:rFonts w:ascii="WP Greek Century" w:hAnsi="WP Greek Century"/></w:rPr><w:t>&#xF058;&#xF05A;&#xF05C;&#xF060;&#xF062;&#xF067;&#xF068;&#xF06D;&#xF070;&#xF071;&#xF076;&#xF077;&#xF078;&#xF06E;&#xF074;&#xF079;</w:t></w:r></w:p>' +
      '</w:body></w:document>';
    const expected = 'ΆΆάώ\uFFFDέήίόύεϑϒ;·΅῭`\uFFFD\uFFFD\uFFFD';
    const docx = await buildMinimalDocx(documentXml);
    const txt = (await convertFile(docx, 'docx', 'txt', {}, 'wp-greek-accented.docx')).buffer.toString('utf8');
    expect(txt).toBe(expected);
    expect(txt).not.toMatch(PRIVATE_USE_RE);

    const parsedText = parseDocxXml(documentXml).paragraphs.map((p) => p.text).join('\n');
    expect(parsedText).toBe(expected);
    expect(parsedText).not.toMatch(PRIVATE_USE_RE);
  });
});

describe('real pre-R13 DWG and Word Wingdings rare samples', () => {
  for (const sample of PRE_R13_DWG_CASES) {
    it(
      `${sample.id}: identifies ${sample.magic} (${sample.release}) and refuses conversion with 422 UnsupportedDwgVersionError`,
      async (ctx) => {
        const { bytes } = await requireRealworldSample(ctx, sample.id);
        const detected = identifyDwgVersion(bytes);
        expect(detected).toEqual({ magic: sample.magic, release: sample.release, readable: false });
        expect(() => assertReadableDwg(bytes)).toThrow(UnsupportedDwgVersionError);
        await expect(convertFile(bytes, 'dwg', 'svg', {}, sample.id)).rejects.toMatchObject({
          name: 'UnsupportedDwgVersionError',
          status: 422,
          magic: sample.magic,
        });
      },
      TEST_TIMEOUT_MS
    );
  }

  it(
    `${WINGDINGS_DOC_ID}: decodes all four real Word 97-2003 Wingdings check/cross glyphs without PUA leaks`,
    async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, WINGDINGS_DOC_ID);
      const text = extractTextFromDoc(bytes);
      expect(text).toContain('\u{1F5F6}\tWindings cross');
      expect(text).toContain('\u2713\tWindings check');
      expect(text).toContain('\u{1F5F7}\tWindings cross in a box');
      expect(text).toContain('\u{1F5F9}\tWindings check in a box');
      expect(text).not.toMatch(PRIVATE_USE_RE);
      expect(text).not.toContain('\uFFFD');
    },
    TEST_TIMEOUT_MS
  );

  it(
    `${WINGDINGS_SYM_DOCX_ID}: decodes real DOCX <w:sym w:font="Wingdings"> elements across both docx-model and parseDocxXml`,
    async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, WINGDINGS_SYM_DOCX_ID);
      const txt = (await convertFile(bytes, 'docx', 'txt', {}, WINGDINGS_SYM_DOCX_ID)).buffer.toString('utf8');
      expect(txt).toContain('\u2713'); // Wingdings F0FC check mark
      expect(txt).toContain('\u2B8A'); // Wingdings F0DC right arrow
      expect(txt).toContain('\u2780'); // Wingdings F081 circled 1
      expect(txt).not.toMatch(PRIVATE_USE_RE);

      const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string');
      const parsedText = parseDocxXml(xml).paragraphs.map((p) => p.text).join('\n');
      expect(parsedText).toContain('\u2713');
      expect(parsedText).toContain('\u2B8A');
      expect(parsedText).toContain('\u2780');
      expect(parsedText).not.toMatch(PRIVATE_USE_RE);
    },
    TEST_TIMEOUT_MS
  );

  it(
    `${WINGDINGS2_DOCX_ID}: decodes real DOCX Wingdings 2 check boxes (☑ and ⮽) across both docx-model and parseDocxXml`,
    async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, WINGDINGS2_DOCX_ID);
      const txt = (await convertFile(bytes, 'docx', 'txt', {}, WINGDINGS2_DOCX_ID)).buffer.toString('utf8');
      expect(txt).toBe('do tick mark if Ok (\u2611) and (\u2BBD) if Not Ok');
      expect(txt).not.toMatch(PRIVATE_USE_RE);

      const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string');
      const parsedText = parseDocxXml(xml).paragraphs.map((p) => p.text).join('\n');
      expect(parsedText).toBe('do tick mark if Ok (\u2611) and (\u2BBD) if Not Ok');
      expect(parsedText).not.toMatch(PRIVATE_USE_RE);
    },
    TEST_TIMEOUT_MS
  );
});

function inlineQtBitmaps(skSource: Buffer, pngById: Readonly<Record<string, Buffer>>): Buffer {
  const outLines: string[] = [];
  for (const line of skSource.toString('latin1').split('\n')) {
    const match = line.match(/^bm\((-?\d+),/);
    const png = match ? pngById[match[1]] : undefined;
    if (match && png) {
      outLines.push(`bm(${match[1]})`);
      const b64 = png.toString('base64');
      for (let i = 0; i < b64.length; i += 76) outLines.push(b64.slice(i, i + 76));
      outLines.push('-');
    } else {
      outLines.push(line);
    }
  }
  return Buffer.from(outLines.join('\n'), 'latin1');
}

describe('real Sketch landscape, embedded-picture orientation, Inkscape sK1, and CMYK JPEG samples', () => {
  it(
    `${QT_STANDARD_VIEWS_SK_ID}: parses layout('A3', 1) landscape and draws real Qt PNGs right-side up matching im((x, 82))`,
    async (ctx) => {
      const sk = (await requireRealworldSample(ctx, QT_STANDARD_VIEWS_SK_ID)).bytes;
      const listPng = (await requireRealworldSample(ctx, QT_PLASTIQUE_LISTVIEW_ID)).bytes;
      const treePng = (await requireRealworldSample(ctx, QT_PLASTIQUE_TREEVIEW_ID)).bytes;
      const tablePng = (await requireRealworldSample(ctx, QT_PLASTIQUE_TABLEVIEW_ID)).bytes;

      const parsed = readSketch(sk);
      expect(parsed.pages).toHaveLength(1);
      expect(parsed.pages[0].width).toBeCloseTo(1190.55, 1);
      expect(parsed.pages[0].height).toBeCloseTo(841.89, 1);
      expect(parsed.losses).toContain('pictures kept in files beside the drawing are not read');

      const inlined = inlineQtBitmaps(sk, {
        '-1090754548': listPng,
        '-1090737652': treePng,
        '-1090629812': tablePng,
      });
      const svg = await sketchToSvg(inlined);
      expect(svg).toContain('viewBox="0 0 1190.55 841.89"');
      expect(svg).toContain('<image transform="matrix(1 0 0 1 80 584.89)" width="251" height="175"');
      expect(svg).toContain('<image transform="matrix(1 0 0 1 360 584.89)" width="251" height="175"');
      expect(svg).toContain('<image transform="matrix(1 0 0 1 640 584.89)" width="251" height="175"');

      // Reverse-verifiable top-row orientation check: in plastique-treeview.png the gray column header sits near row 12
      // while the white content area sits near row 140; vertical inversion swaps those rows and fails the comparison.
      const rendered = await sharp(Buffer.from(svg)).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
      const refTree = await sharp(treePng).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
      const meanLuma = (data: Buffer, width: number, x0: number, y: number, span: number): number => {
        let sum = 0;
        for (let dx = 0; dx < span; dx++) {
          const i = (y * width + (x0 + dx)) * 3;
          sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
        }
        return sum / span;
      };
      const refTopHeader = meanLuma(refTree.data, refTree.info.width, 20, 12, 160);
      const refLowerRows = meanLuma(refTree.data, refTree.info.width, 20, 140, 160);
      const renderedTop = meanLuma(rendered.data, rendered.info.width, 360 + 20, Math.round(584.89 + 12), 160);
      const renderedLower = meanLuma(rendered.data, rendered.info.width, 360 + 20, Math.round(584.89 + 140), 160);
      expect(refLowerRows - refTopHeader).toBeGreaterThan(15);
      expect(Math.abs(renderedTop - refTopHeader)).toBeLessThan(8);
      expect(Math.abs(renderedLower - refLowerRows)).toBeLessThan(8);
      expect(renderedLower - renderedTop).toBeGreaterThan(15);
    },
    TEST_TIMEOUT_MS
  );

  it(
    `${QT_SHAPEDCLOCK_SK_ID}: preserves text labels and arrow coordinates around im((30, 697.5))`,
    async (ctx) => {
      const sk = (await requireRealworldSample(ctx, QT_SHAPEDCLOCK_SK_ID)).bytes;
      const parsed = readSketch(sk);
      expect(parsed.pages).toHaveLength(1);
      expect(parsed.pages[0].width).toBeCloseTo(595.28, 1);
      expect(parsed.pages[0].height).toBeCloseTo(841.89, 1);
      const svg = await sketchToSvg(sk);
      expect(svg).toContain('viewBox="0 0 595.28 841.89"');
      expect(svg).toContain('d="M25 24.39L87.5 76.89"');
      const labels = [...svg.matchAll(/<tspan[^>]*>([^<]+)<\/tspan>/g)].map((m) => m[1]);
      expect(labels).toEqual(['frameGeometry().topLeft()', 'event-&gt;globalPos()', 'dragPosition']);
    },
    TEST_TIMEOUT_MS
  );

  it(
    `${INKSCAPE_SK1_ID}: converts real Inkscape ##sK1 1 2 output with bare page(), 3-hex Unicode escapes, and RGBA fills`,
    async (ctx) => {
      const sk1 = (await requireRealworldSample(ctx, INKSCAPE_SK1_ID)).bytes;
      const svg = (await convertFile(sk1, 'sk1', 'svg', {}, INKSCAPE_SK1_ID)).buffer.toString('utf8');
      expect(svg).toContain('viewBox="0 0 800 800"');
      expect(svg).toContain('>Hello World</tspan>');
      expect(svg).toContain('>UPPER</tspan>');
      expect(svg).toContain('>Grouped</tspan>');
      expect(svg).toContain('>text</tspan>');
      expect(svg).toContain('fill-opacity="0.5"');

      const png = (await convertFile(sk1, 'sk1', 'png', {}, INKSCAPE_SK1_ID)).buffer;
      const meta = await sharp(png).metadata();
      expect(meta.width).toBeGreaterThan(100);
      expect(meta.width).toBe(meta.height);

      const pdf = (await convertFile(sk1, 'sk1', 'pdf', {}, INKSCAPE_SK1_ID)).buffer;
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    },
    TEST_TIMEOUT_MS
  );

  it(
    `${MMMV_NOTES_SK1_ID}: converts a real sK1 editor-saved drawing with zero losses and matches sK1's own exported reference SVG`,
    async (ctx) => {
      const sk1 = (await requireRealworldSample(ctx, MMMV_NOTES_SK1_ID)).bytes;
      const refSvg = (await requireRealworldSample(ctx, MMMV_NOTES_REF_SVG_ID)).bytes;

      const parsed = readSketch(sk1);
      expect(parsed.format).toBe('sk1');
      expect(parsed.sized).toBe(true);
      expect(parsed.pages).toHaveLength(1);
      expect(parsed.pages[0].width).toBeCloseTo(268.347, 3);
      expect(parsed.pages[0].height).toBeCloseTo(268.347, 3);
      expect([...parsed.losses]).toEqual([]);

      const svg = (await convertFile(sk1, 'sk1', 'svg', {}, MMMV_NOTES_SK1_ID)).buffer.toString('utf8');
      expect(svg).toContain('viewBox="0 0 268.347 268.347"');
      expect(svg).toContain('fill="#5dff38"');
      expect(svg).toContain('stroke="#000000" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"');
      expect(svg.match(/<path /g)).toHaveLength(8);
      expect(svg).toContain('d="M74.173 134.174L134.173 14.174L194.173 134.174"');
      expect(svg).toContain('d="M14.173 254.174L14.173 14.174L134.173 254.174L254.173 14.174L254.173 254.174"');

      // Compare rendered pixels against sK1/UniConvertor's own exported SVG at identical 268x268 RGB dimensions.
      const ours = await sharp(Buffer.from(svg)).resize(268, 268).flatten({ background: '#ffffff' }).raw().toBuffer();
      const ref = await sharp(refSvg).resize(268, 268).flatten({ background: '#ffffff' }).raw().toBuffer();
      expect(ours.length).toBe(268 * 268 * 3);
      expect(ref.length).toBe(ours.length);
      let mad = 0;
      for (let i = 0; i < ours.length; i++) mad += Math.abs(ours[i] - ref[i]);
      expect(mad / ours.length).toBeLessThan(1);

      const png = (await convertFile(sk1, 'sk1', 'png', {}, MMMV_NOTES_SK1_ID)).buffer;
      const meta = await sharp(png).metadata();
      expect(meta.width).toBeGreaterThan(100);
      expect(meta.width).toBe(meta.height);

      const pdf = (await convertFile(sk1, 'sk1', 'pdf', {}, MMMV_NOTES_SK1_ID)).buffer;
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    },
    TEST_TIMEOUT_MS
  );

  it('re-encodes CMYK JPEG embedded pictures to sRGB PNG without channel inversion', async () => {
    const redPixels = Buffer.alloc(16 * 16 * 3);
    for (let i = 0; i < 16 * 16; i++) redPixels[i * 3] = 255;
    const cmykJpeg = await sharp(redPixels, { raw: { width: 16, height: 16, channels: 3 } })
      .toColourspace('cmyk')
      .jpeg({ quality: 100 })
      .toBuffer();
    const meta = await sharp(cmykJpeg).metadata();
    expect(meta.space).toBe('cmyk');

    const picture = await prepareSketchPicture(cmykJpeg, new PictureBudget());
    expect(picture).not.toBeNull();
    expect(picture!.href.startsWith('data:image/png;base64,')).toBe(true);
    const decoded = await sharp(Buffer.from(picture!.href.split(',')[1], 'base64')).raw().toBuffer({ resolveWithObject: true });
    expect(decoded.info.channels).toBe(3);
    expect(decoded.data[0]).toBeGreaterThan(200);
    expect(decoded.data[1]).toBeLessThan(30);
    expect(decoded.data[2]).toBeLessThan(30);
  });
});
