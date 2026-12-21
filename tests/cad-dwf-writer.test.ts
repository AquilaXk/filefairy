import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { convertFile } from '../src/lib/conversions';
import { parseDxfDrawing, type DxfDrawing } from '../src/lib/conversions/cad-dxf';
import { entityInk, sheetPage } from '../src/lib/conversions/cad-dwf-paths';
import { readDwfDocument } from '../src/lib/conversions/cad-dwf-reader';
import { dxfDrawingToDwf, MAX_DWF_SHEETS, MAX_DWF_W2D_ENTITIES, sheetsToDwf } from '../src/lib/conversions/cad-dwf-writer';
import { dxfDrawingToDwfx, MAX_DWFX_PATH_SEGMENTS, MAX_DWFX_SHEETS, sheetsToDwfx } from '../src/lib/conversions/cad-dwfx-writer';
import { getFormatByExtension } from '../src/lib/registry';
import { resolveResourceClass } from '../src/lib/queue/resource-class';
import { CadExpansionLimitError, CadGeometryError, UnprocessableCadInputError } from '../src/lib/types';
import type { NormalizedSheet } from '../src/lib/conversions/vendor/ezdwf/normalized';
import { getOracleToolPath, requireOracleTool } from './helpers/differential-oracle';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipUnless, skipWithoutTools } from './helpers/strict-skip';

const TIMEOUT_MS = 120_000;

/** Minimal ASCII DXF covering LINE, LWPOLYLINE (open & closed), CIRCLE, ARC, TEXT (plain, rotated, leading brace, Unicode), and MTEXT. */
const RICH_DXF = Buffer.from(
  [
    '0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1015', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES',
    // LINE (0,0) -> (100,0)
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '100', '21', '0',
    // Closed LWPOLYLINE rectangle (10,10)-(90,10)-(90,50)-(10,50)
    '0', 'LWPOLYLINE', '8', '0', '90', '4', '70', '1',
    '10', '10', '20', '10', '10', '90', '20', '10', '10', '90', '20', '50', '10', '10', '20', '50',
    // Open LWPOLYLINE
    '0', 'LWPOLYLINE', '8', '0', '90', '3', '70', '0',
    '10', '0', '20', '60', '10', '50', '20', '80', '10', '100', '20', '60',
    // CIRCLE center (50,30) r=15
    '0', 'CIRCLE', '8', '0', '10', '50', '20', '30', '40', '15',
    // ARC center (50,30) r=20 from 0 to 135 deg
    '0', 'ARC', '8', '0', '10', '50', '20', '30', '40', '20', '50', '0', '51', '135',
    // Plain TEXT
    '0', 'TEXT', '8', '0', '10', '15', '20', '15', '40', '6', '1', 'PLAN A-101',
    // Rotated TEXT with leading '{' (must be escaped as '{}' in XPS UnicodeString) and XML meta-chars
    '0', 'TEXT', '8', '0', '10', '60', '20', '25', '40', '5', '50', '90', '1', '{NOTE} <A&B>',
    // Unicode MTEXT with two lines
    '0', 'MTEXT', '8', '0', '10', '20', '20', '75', '40', '5', '1', 'Line1\\P설계도',
    '0', 'ENDSEC', '0', 'EOF', '',
  ].join('\n'),
  'utf-8'
);

/** Geometry-only DXF with zero text (verifies no fonts are embedded when unnecessary). */
const LINES_ONLY_DXF = Buffer.from(
  [
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '80', '21', '40',
    '0', 'CIRCLE', '8', '0', '10', '40', '20', '20', '40', '10',
    '0', 'ENDSEC', '0', 'EOF', '',
  ].join('\n'),
  'utf-8'
);

/** De-obfuscates the first 32 bytes of an ECMA-388 `.odttf` font using the reversed GUID bytes from its filename. */
function deobfuscateOdttf(data: Buffer, partName: string): Buffer {
  const filename = partName.slice(partName.lastIndexOf('/') + 1);
  const guidHex = filename.split('.')[0].replace(/-/g, '');
  const key = Buffer.from(guidHex, 'hex').reverse();
  const out = Buffer.from(data);
  for (let i = 0; i < Math.min(32, out.length); i += 1) out[i] ^= key[i % 16];
  return out;
}

/** Builds a minimal 3-sheet DWF 6 package for multi-sheet allLayouts writer testing. */
async function buildThreeSheetDwf(): Promise<Buffer> {
  const zip = new JSZip();
  const sections: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const dir = `s${i}`;
    sections.push(
      `<dwf:Section type="com.autodesk.dwf.ePlot" name="Sheet${i}" title="Plan ${i}"><dwf:Toc>` +
        `<dwf:Resource role="descriptor" mime="text/xml" href="${dir}/descriptor.xml"/>` +
        `<dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="${dir}/main.w2d"/>` +
        `</dwf:Toc></dwf:Section>`
    );
    zip.file(
      `${dir}/descriptor.xml`,
      `<ePlot:Page xmlns:ePlot="DWF-ePlot:1.2" version="1.2" plotOrder="${i}" name="Plan ${i}">` +
        `<ePlot:Paper show="true" units="mm" width="${100 + i * 20}" height="80"/>` +
        `<ePlot:Resources><ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="${dir}/main.w2d"/></ePlot:Resources></ePlot:Page>`
    );
    zip.file(
      `${dir}/main.w2d`,
      `(W2D V06.00)(Color 20 80 180 255)(LineWeight 2)(Line 10 10 ${50 + i * 10} 60)(Circle 40 40 15)(Font (Height 8))(Text 12 65 'Sheet ${i}')(EndOfDWF)`
    );
  }
  zip.file('manifest.xml', `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${sections.join('')}</dwf:Sections></dwf:Manifest>`);
  return Buffer.concat([Buffer.from('(DWF V06.00)'), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })]);
}

describe('registry and resource-class coverage for DWF and DWFx targets', () => {
  it('advertises dwf and dwfx across all 2D CAD formats', () => {
    const dwgTargets = ['bmp', 'cgm', 'dwf', 'dwfx', 'dwg', 'dxf', 'eps', 'gif', 'jpg', 'pdf', 'png', 'svg', 'tiff', 'wmf', 'zip'];
    for (const source of ['dwg', 'dgn', 'dws', 'dwt']) {
      const def = getFormatByExtension(source);
      expect([...(def?.targetFormats ?? [])].sort(), source).toEqual(dwgTargets);
    }
    expect([...(getFormatByExtension('dxf')?.targetFormats ?? [])].sort()).toEqual([
      'bmp', 'cgm', 'dwf', 'dwfx', 'dwg', 'eps', 'gif', 'jpg', 'pdf', 'png', 'svg', 'tiff', 'wmf', 'zip',
    ]);
    expect(getFormatByExtension('dwf')?.mimeType).toBe('drawing/x-dwf');
    expect(getFormatByExtension('dwfx')?.mimeType).toBe('model/vnd.dwfx+xps');
    expect([...(getFormatByExtension('dwf')?.targetFormats ?? [])].sort()).toEqual([
      'bmp', 'cgm', 'dwfx', 'dwg', 'dxf', 'eps', 'gif', 'jpg', 'pdf', 'png', 'svg', 'tiff', 'wmf',
    ]);
    expect([...(getFormatByExtension('dwfx')?.targetFormats ?? [])].sort()).toEqual([
      'bmp', 'cgm', 'dwf', 'dwg', 'dxf', 'eps', 'gif', 'jpg', 'pdf', 'png', 'svg', 'tiff', 'wmf',
    ]);
  });

  it('classifies dwf, dwfx, dws, and dwt conversions in the memory CAD resource class', () => {
    expect(resolveResourceClass('dxf', 'dwfx')).toBe('memory');
    expect(resolveResourceClass('dxf', 'dwf')).toBe('memory');
    expect(resolveResourceClass('dwf', 'dwfx')).toBe('memory');
    expect(resolveResourceClass('dwfx', 'dwf')).toBe('memory');
    expect(resolveResourceClass('dws', 'dwfx')).toBe('memory');
    expect(resolveResourceClass('dwt', 'dwf')).toBe('memory');
  });
});

describe('DXF -> DWFx writer (OPC / ECMA-388 OpenXPS + DWFx manifest)', () => {
  it('writes a compliant OPC/XPS/DWFx package with exact vector geometry, escaped Glyphs, and obfuscated OpenType fonts', async () => {
    const res = await convertFile(RICH_DXF, 'dxf', 'dwfx', {}, 'floorplan.dxf');
    expect(res.mimeType).toBe('model/vnd.dwfx+xps');
    expect(res.filename).toBe('floorplan.dwfx');
    expect(res.buffer.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const zip = await JSZip.loadAsync(res.buffer);
    const names = Object.keys(zip.files).sort();
    expect(names).toContain('[Content_Types].xml');
    expect(names).toContain('_rels/.rels');
    expect(names).toContain('docProps/core.xml');
    expect(names).toContain('DWFDocumentSequence.dwfseq');
    expect(names).toContain('_rels/DWFDocumentSequence.dwfseq.rels');
    expect(names).toContain('dwf/manifest.xml');
    expect(names).toContain('FixedDocumentSequence.fdseq');
    expect(names).toContain('_rels/FixedDocumentSequence.fdseq.rels');
    expect(names).toContain('Documents/1/FixedDocument.fdoc');
    expect(names).toContain('Documents/1/_rels/FixedDocument.fdoc.rels');
    expect(names).toContain('Documents/1/Pages/1.fpage');
    expect(names).toContain('Documents/1/Pages/_rels/1.fpage.rels');

    const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
    expect(contentTypes).toContain('application/vnd.ms-package.xps-fixeddocumentsequence+xml');
    expect(contentTypes).toContain('application/vnd.adsk-package.dwfx-dwfdocumentsequence+xml');
    expect(contentTypes).toContain('application/vnd.ms-package.obfuscated-opentype');

    const rootRels = await zip.file('_rels/.rels')!.async('string');
    expect(rootRels).toContain('Target="/FixedDocumentSequence.fdseq"');
    expect(rootRels).toContain('Target="/DWFDocumentSequence.dwfseq"');

    const dwfSeq = await zip.file('DWFDocumentSequence.dwfseq')!.async('string');
    expect(dwfSeq).toContain('<DWFDocumentSequence xmlns="http://schemas.dwf.autodesk.com/dwfx/2006/11">');
    expect(dwfSeq).toContain('<ManifestReference Source="/dwf/manifest.xml"/>');

    const dwfSeqRels = await zip.file('_rels/DWFDocumentSequence.dwfseq.rels')!.async('string');
    expect(dwfSeqRels).toContain('Type="http://schemas.autodesk.com/dwfx/2007/relationships/document"');
    expect(dwfSeqRels).toContain('Target="/dwf/manifest.xml"');

    const dwfManifest = await zip.file('dwf/manifest.xml')!.async('string');
    expect(dwfManifest).toContain('objectId="715941D4-1AC2-4545-8185-BC40E053B551"');

    const coreProps = await zip.file('docProps/core.xml')!.async('string');
    expect(coreProps).toContain('<dc:title>floorplan</dc:title>');

    const pageXml = await zip.file('Documents/1/Pages/1.fpage')!.async('string');
    expect(pageXml).toContain('<FixedPage Width=');
    expect(pageXml).toContain('<Path Data="');
    expect(pageXml).toContain(' A ');
    expect(pageXml).toContain(' Z');
    expect(pageXml).toContain('UnicodeString="PLAN A-101"');
    // Leading '{' must be escaped with '{}' per ECMA-388, and XML meta-chars must be escaped.
    expect(pageXml).toContain('UnicodeString="{}{NOTE} &lt;A&amp;B&gt;"');
    expect(pageXml).toContain('RenderTransform="');
    expect(pageXml).toContain('UnicodeString="Line1"');
    expect(pageXml).toContain('UnicodeString="설계도"');

    const fontParts = names.filter((n) => n.startsWith('Resources/Fonts/') && n.endsWith('.odttf'));
    expect(fontParts.length).toBeGreaterThanOrEqual(1);
    const pageRels = await zip.file('Documents/1/Pages/_rels/1.fpage.rels')!.async('string');
    for (const part of fontParts) {
      expect(pageRels).toContain(`Target="/${part}"`);
      const rawFont = deobfuscateOdttf(await zip.file(part)!.async('nodebuffer'), part);
      const tag = rawFont.subarray(0, 4).toString('latin1');
      const isSfnt = tag === 'OTTO' || tag === 'ttcf' || tag === 'true' || rawFont.readUInt32BE(0) === 0x00010000;
      expect(isSfnt, `deobfuscated ${part} header ${rawFont.subarray(0, 4).toString('hex')}`).toBe(true);
    }
  }, TIMEOUT_MS);

  it('omits font resources when a DXF drawing has geometry only', async () => {
    const res = await convertFile(LINES_ONLY_DXF, 'dxf', 'dwfx', {}, 'lines.dxf');
    const zip = await JSZip.loadAsync(res.buffer);
    expect(Object.keys(zip.files).filter((n) => n.endsWith('.odttf'))).toEqual([]);
    const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
    expect(contentTypes).not.toContain('obfuscated-opentype');
    const pageXml = await zip.file('Documents/1/Pages/1.fpage')!.async('string');
    expect(pageXml).toContain('<Path Data="');
    expect(pageXml).not.toContain('<Glyphs');
  });

  it('produces a DWFx that renders to non-blank PNG and SVG with all text preserved', async () => {
    const dwfx = await convertFile(RICH_DXF, 'dxf', 'dwfx', {}, 'floorplan.dxf');
    const doc = await readDwfDocument(dwfx.buffer, 'floorplan.dwfx');
    expect(doc.kind).toBe('dwfx');
    expect(doc.sheets).toHaveLength(1);
    const texts = doc.sheets[0].entities.flatMap((e) => (e.geometry.kind === 'text' ? [e.geometry.text] : []));
    expect(texts).toContain('PLAN A-101');
    expect(texts).toContain('{NOTE} <A&B>');
    expect(texts).toContain('Line1');
    expect(texts).toContain('설계도');

    const png = await convertFile(dwfx.buffer, 'dwfx', 'png', {}, 'floorplan.dwfx');
    const { channels } = await sharp(png.buffer).greyscale().stats();
    expect(channels[0].min).toBeLessThan(200);
    expect(channels[0].stdev).toBeGreaterThan(1);
  }, TIMEOUT_MS);

  const missingGxps = skipWithoutTools('gxps', 'pdftoppm');
  it.skipIf(missingGxps)('renders generated DWFx (paths, rotated text, Unicode CJK, and embedded ImageBrush) cleanly in GhostXPS', async () => {
    const gxps = requireOracleTool('gxps');
    const pdftoppm = requireOracleTool('pdftoppm');
    const renderDwfxPagePng = (dwfxPath: string, prefix: string, dpi: number): string => {
      const pdfPath = `${prefix}.pdf`;
      execFileSync(gxps, ['-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', `-sOutputFile=${pdfPath}`, dwfxPath], {
        stdio: 'pipe',
      });
      execFileSync(pdftoppm, ['-png', '-r', String(dpi), '-f', '1', '-l', '1', '-singlefile', pdfPath, prefix], {
        stdio: 'pipe',
      });
      return `${prefix}.png`;
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwfx-gxps-'));
    try {
      const richDwfx = await convertFile(RICH_DXF, 'dxf', 'dwfx', {}, 'floorplan.dxf');
      const richPath = path.join(tmp, 'rich.dwfx');
      fs.writeFileSync(richPath, richDwfx.buffer);
      const richPng = renderDwfxPagePng(richPath, path.join(tmp, 'rich'), 150);
      const richStats = await sharp(richPng).greyscale().stats();
      expect(richStats.channels[0].min).toBeLessThan(128);
      expect(richStats.channels[0].stdev).toBeGreaterThan(5);

      // Embedded raster image in DWF -> DWFx ImageBrush with 96-dpi PNG
      const redPng = await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
      })
        .png()
        .toBuffer();
      const imgSheet: NormalizedSheet = {
        sectionIndex: 0,
        name: 'Raster',
        title: 'Raster',
        plotOrder: 1,
        units: 'mm',
        paperBounds: [0, 0, 100, 100],
        clip: null,
        contentBounds: [0, 0, 100, 100],
        contentShift: null,
        backgroundColor: [255, 255, 255],
        entities: [
          {
            sectionIndex: 0,
            streamIndex: 0,
            entityIndex: 0,
            resourceHref: 'sheet.w2d',
            resourceRole: '2d streaming graphics',
            isMarkup: false,
            geometry: {
              kind: 'image',
              image: { format: 'png', identifier: 1, columns: 16, rows: 16, min: { x: 10, y: 10 }, max: { x: 90, y: 90 }, colorMap: [], data: redPng },
            },
            clips: [],
            localClips: [],
            glyphOutline: null,
            style: {
              layerNumber: 0,
              layerName: '0',
              color: [0, 0, 0, 255],
              colorIndex: null,
              linePattern: null,
              lineWeightLogical: null,
              nominalStrokeWidth: null,
              fill: false,
              fillPattern: null,
              font: { name: null, canonicalName: null, charset: null, pitch: null, family: null, bold: null, italic: null, underlined: null, height: null, rotation: null, widthScale: null, spacing: null, oblique: null, flags: null },
              fontHeight: null,
              fontRotationDegrees: null,
              visible: true,
              viewport: null,
              strokeColor: null,
              fillColor: null,
              opacity: 1,
              strokeDashArray: [],
              strokeDashOffset: 0,
              fillBrush: null,
              strokeBrush: null,
              strokeThickness: null,
              strokeLineJoin: null,
              strokeStartLineCap: null,
              strokeMiterLimit: null,
            },
            source: { offset: 0, length: 1, opcode: 'Image', decodedOffset: null, decodedLength: null, compressionDepth: 0 },
          },
        ],
        markupEntities: [],
      };
      const imgDwfx = await sheetsToDwfx([imgSheet], 'raster');
      const imgPath = path.join(tmp, 'img.dwfx');
      fs.writeFileSync(imgPath, imgDwfx);
      const imgPng = renderDwfxPagePng(imgPath, path.join(tmp, 'img'), 72);
      const rgbStats = await sharp(imgPng).stats();
      expect(rgbStats.channels[0].mean).toBeGreaterThan(240);
      expect(rgbStats.channels[1].mean).toBeLessThan(150);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);
});

describe('DXF -> DWF 6 ePlot writer', () => {
  it('writes a compliant (DWF V06.00) ZIP package with manifest, ePlot descriptor, and W2D V06.00 stream', async () => {
    const res = await convertFile(RICH_DXF, 'dxf', 'dwf', {}, 'floorplan.dxf');
    expect(res.mimeType).toBe('drawing/x-dwf');
    expect(res.filename).toBe('floorplan.dwf');
    expect(res.buffer.subarray(0, 12).toString('latin1')).toBe('(DWF V06.00)');

    const zip = await JSZip.loadAsync(res.buffer);
    const manifest = await zip.file('manifest.xml')!.async('string');
    expect(manifest).toContain('type="com.autodesk.dwf.ePlot"');
    expect(manifest).toContain('href="sheet_1/descriptor.xml"');
    expect(manifest).toContain('href="sheet_1/drawing.w2d"');

    const descriptor = await zip.file('sheet_1/descriptor.xml')!.async('string');
    expect(descriptor).toContain('<ePlot:Paper show="true" units="mm"');
    expect(descriptor).toContain('mime="application/x-w2d"');

    const w2d = await zip.file('sheet_1/drawing.w2d')!.async('string');
    expect(w2d.startsWith('(W2D V06.00)')).toBe(true);
    expect(w2d).toContain("(Units 'mm'");
    expect(w2d).toContain('(Line ');
    expect(w2d).toContain('(Polyline ');
    expect(w2d).toContain('(Circle ');
    expect(w2d).toContain("'PLAN A-101'");
    expect(w2d).toContain("'{NOTE} <A&B>'");
    // Korean Unicode text encoded as UTF-16BE hex string for full W2D fidelity
    expect(w2d).toContain('"C124ACC4B3C4"');
    expect(w2d.trimEnd().endsWith('(EndOfDWF)')).toBe(true);
  });

  it('produces a DWF 6 package that reads back with exact entity structure and renders non-blank', async () => {
    const dwf = await convertFile(RICH_DXF, 'dxf', 'dwf', {}, 'floorplan.dxf');
    const doc = await readDwfDocument(dwf.buffer, 'floorplan.dwf');
    expect(doc.kind).toBe('dwf_package');
    expect(doc.release).toBe('06.00');
    expect(doc.sheets).toHaveLength(1);
    const kinds = doc.sheets[0].entities.map((e) => e.geometry.kind);
    expect(kinds).toContain('line');
    expect(kinds).toContain('polyline');
    expect(kinds).toContain('circle');
    expect(kinds).toContain('arc');
    expect(kinds).toContain('text');
    const texts = doc.sheets[0].entities.flatMap((e) => (e.geometry.kind === 'text' ? [e.geometry.text] : []));
    expect(texts).toContain('PLAN A-101');
    expect(texts).toContain('설계도');

    const svg = await convertFile(dwf.buffer, 'dwf', 'svg', {}, 'floorplan.dwf');
    expect(svg.buffer.toString('utf-8')).toContain('PLAN A-101');
  }, TIMEOUT_MS);

  it('normalizes huge DXF coordinates without overflowing signed 32-bit W2D integers', async () => {
    const hugeDxf = Buffer.from(
      [
        '0', 'SECTION', '2', 'ENTITIES',
        '0', 'LINE', '8', '0', '10', '1000000000', '20', '-1000000000', '11', '1000000100', '21', '-999999900',
        '0', 'ENDSEC', '0', 'EOF', '',
      ].join('\n'),
      'utf-8'
    );
    const dwf = await convertFile(hugeDxf, 'dxf', 'dwf', {}, 'huge.dxf');
    const doc = await readDwfDocument(dwf.buffer, 'huge.dwf');
    expect(doc.sheets).toHaveLength(1);
    expect(doc.sheets[0].entities).toHaveLength(1);
    expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });
});

describe('DWF <-> DWFx conversion and multi-sheet allLayouts', () => {
  it('converts a 3-sheet DWF to 1-page DWFx by default and 3-page DWFx with allLayouts: true, then back to 3-sheet DWF', async () => {
    const multiDwf = await buildThreeSheetDwf();

    const singleDwfx = await convertFile(multiDwf, 'dwf', 'dwfx', {}, 'plans.dwf');
    expect(singleDwfx.mimeType).toBe('model/vnd.dwfx+xps');
    expect(singleDwfx.filename).toBe('plans.dwfx');
    const singleZip = await JSZip.loadAsync(singleDwfx.buffer);
    expect(Object.keys(singleZip.files).filter((n) => n.endsWith('.fpage'))).toEqual(['Documents/1/Pages/1.fpage']);

    const allDwfx = await convertFile(multiDwf, 'dwf', 'dwfx', { allLayouts: true }, 'plans.dwf');
    const allZip = await JSZip.loadAsync(allDwfx.buffer);
    expect(Object.keys(allZip.files).filter((n) => n.endsWith('.fpage')).sort()).toEqual([
      'Documents/1/Pages/1.fpage',
      'Documents/1/Pages/2.fpage',
      'Documents/1/Pages/3.fpage',
    ]);
    const dwfManifest = await allZip.file('dwf/manifest.xml')!.async('string');
    expect(dwfManifest).toContain('title="Plan 1"');
    expect(dwfManifest).toContain('title="Plan 2"');
    expect(dwfManifest).toContain('title="Plan 3"');

    const backToDwf = await convertFile(allDwfx.buffer, 'dwfx', 'dwf', { allLayouts: true }, 'plans.dwfx');
    expect(backToDwf.mimeType).toBe('drawing/x-dwf');
    expect(backToDwf.filename).toBe('plans.dwf');
    const backZip = await JSZip.loadAsync(backToDwf.buffer);
    expect(Object.keys(backZip.files).filter((n) => n.endsWith('.w2d')).sort()).toEqual([
      'sheet_1/drawing.w2d',
      'sheet_2/drawing.w2d',
      'sheet_3/drawing.w2d',
    ]);
    const readBack = await readDwfDocument(backToDwf.buffer, 'plans.dwf');
    expect(readBack.sheets).toHaveLength(3);
  }, TIMEOUT_MS);

  it('converts real DWF and DWFx corpus samples in both directions', async (ctx) => {
    const site = await requireRealworldSample(ctx, 'aspose-cad-site.dwf');
    const siteDwfx = await convertFile(site.bytes, 'dwf', 'dwfx', {}, 'site.dwf');
    expect(siteDwfx.mimeType).toBe('model/vnd.dwfx+xps');
    const siteDoc = await readDwfDocument(siteDwfx.buffer, 'site.dwfx');
    expect(siteDoc.kind).toBe('dwfx');
    expect(siteDoc.sheets[0].entities.length).toBeGreaterThan(50);

    const dino = await requireRealworldSample(ctx, 'aspose-cad-tyrannosaurus.dwfx');
    const dinoDwf = await convertFile(dino.bytes, 'dwfx', 'dwf', {}, 'dino.dwfx');
    expect(dinoDwf.mimeType).toBe('drawing/x-dwf');
    expect(dinoDwf.buffer.subarray(0, 12).toString('latin1')).toBe('(DWF V06.00)');
    const dinoDoc = await readDwfDocument(dinoDwf.buffer, 'dino.dwf');
    expect(dinoDoc.kind).toBe('dwf_package');
    expect(dinoDoc.sheets[0].entities.length).toBeGreaterThan(50);

    // Multi-contour filled real sample: house.dwfx has 290 filled entities (134 multi-contour holes)
    const house = await requireRealworldSample(ctx, 'flyfish-file-viewer-house.dwfx');
    const houseDirectPng = await convertFile(house.bytes, 'dwfx', 'png', {}, 'house.dwfx');
    const houseDwf = await convertFile(house.bytes, 'dwfx', 'dwf', {}, 'house.dwfx');
    const houseViaDwfPng = await convertFile(houseDwf.buffer, 'dwf', 'png', {}, 'house.dwf');
    const directStats = await sharp(houseDirectPng.buffer).greyscale().stats();
    const viaDwfStats = await sharp(houseViaDwfPng.buffer).greyscale().stats();
    expect(Math.abs(viaDwfStats.channels[0].stdev - directStats.channels[0].stdev)).toBeLessThan(2);
  }, TIMEOUT_MS);

  it('preserves filled polygons, multi-contour holes, dashed strokes, and huge paper coordinates in DWF output', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/><Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/></Types>'
    );
    zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation" Target="/FixedDocSeq.fdseq" Id="R1"/></Relationships>');
    zip.file('FixedDocSeq.fdseq', '<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/06"><DocumentReference Source="/Documents/1/FixedDocument.fdoc"/></FixedDocumentSequence>');
    zip.file('Documents/1/FixedDocument.fdoc', '<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="Pages/1.fpage"/></FixedDocument>');
    zip.file(
      'Documents/1/Pages/1.fpage',
      `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100">
        <Path Data="M 10,10 L 90,10 L 90,90 L 10,90 Z" Fill="#FFFF0000"/>
        <Path Data="F0 M 20,20 L 80,20 L 80,80 L 20,80 Z M 35,35 L 65,35 L 65,65 L 35,65 Z" Fill="#FF0000FF"/>
        <Path Data="M 5,5 L 95,5" Stroke="#FF008800" StrokeThickness="2" StrokeDashArray="4 2"/>
      </FixedPage>`
    );
    const dwfx = await zip.generateAsync({ type: 'nodebuffer' });
    const dwf = await convertFile(dwfx, 'dwfx', 'dwf', {}, 'fills.dwfx');
    const doc = await readDwfDocument(dwf.buffer, 'fills.dwf');
    const page = sheetPage(doc.sheets[0]);
    const entities = Array.from(doc.sheets[0].entities);
    expect(entities).toHaveLength(3);
    expect(entities[0].geometry.kind).toBe('polygon');
    expect(entityInk(entities[0], page).fill).not.toBeNull();
    expect(entities[1].geometry.kind).toBe('contour_set');
    expect(entityInk(entities[1], page).fill?.evenOdd).toBe(true);
    expect(entities[2].geometry.kind).toBe('line');
    expect(entities[2].style.linePattern).toBe('Dashed');

    // Huge paper (> MAX_LOGICAL_COORD mm) scales cleanly without clamping coordinates
    const hugeSheet: NormalizedSheet = {
      sectionIndex: 0,
      name: 'Huge',
      title: 'Huge',
      plotOrder: 1,
      units: 'mm',
      paperBounds: [0, 0, 1e9, 1e9],
      clip: null,
      contentBounds: [0, 0, 1e9, 1e9],
      contentShift: null,
      backgroundColor: [255, 255, 255],
      entities: [
        {
          ...entities[2],
          geometry: { kind: 'line', points: [{ x: 1e8, y: 1e8 }, { x: 9e8, y: 9e8 }] },
          clips: [{ fillRule: 'even_odd', figures: [] }],
          localClips: [],
        },
      ],
      markupEntities: [],
    };
    const hugeDwf = await sheetsToDwf([hugeSheet]);
    const hugeDoc = await readDwfDocument(hugeDwf, 'huge.dwf');
    const roundLine = hugeDoc.sheets[0].entities.at(0)?.geometry;
    expect(roundLine?.kind).toBe('line');
    if (roundLine?.kind === 'line') {
      expect(roundLine.points[1].x).toBeCloseTo(9e8, -2);
      expect(roundLine.points[1].y).toBeCloseTo(9e8, -2);
    }

    // Empty clip figures must not emit invalid Clip="F0" in DWFx
    const emptyClipDwfx = await sheetsToDwfx([hugeSheet], 'empty-clip');
    const emptyClipZip = await JSZip.loadAsync(emptyClipDwfx);
    const clipPageXml = await emptyClipZip.file('Documents/1/Pages/1.fpage')!.async('string');
    expect(clipPageXml).not.toContain('Clip="F0"');
    expect((await readDwfDocument(emptyClipDwfx, 'empty-clip.dwfx')).sheets[0].entities.length).toBe(1);
  });

  it('reports a conversion warning when converting a DWFx gradient brush to W2D DWF', async () => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/><Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/></Types>'
    );
    zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation" Target="/FixedDocSeq.fdseq" Id="R1"/></Relationships>');
    zip.file('FixedDocSeq.fdseq', '<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/06"><DocumentReference Source="/Documents/1/FixedDocument.fdoc"/></FixedDocumentSequence>');
    zip.file('Documents/1/FixedDocument.fdoc', '<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="Pages/1.fpage"/></FixedDocument>');
    zip.file(
      'Documents/1/Pages/1.fpage',
      `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100">
        <Path Data="M 10,10 L 90,10 L 90,90 L 10,90 Z" Stroke="#FF000000" StrokeThickness="1">
          <Path.Fill><LinearGradientBrush StartPoint="0,0" EndPoint="100,0"><LinearGradientBrush.GradientStops><GradientStop Color="#FFFF0000" Offset="0"/><GradientStop Color="#FF0000FF" Offset="1"/></LinearGradientBrush.GradientStops></LinearGradientBrush></Path.Fill>
        </Path>
      </FixedPage>`
    );
    const dwfx = await zip.generateAsync({ type: 'nodebuffer' });
    const dwf = await convertFile(dwfx, 'dwfx', 'dwf', {}, 'grad.dwfx');
    expect(dwf.mimeType).toBe('drawing/x-dwf');
    expect(dwf.buffer.subarray(0, 12).toString('latin1')).toBe('(DWF V06.00)');
    expect(dwf.metadata?.warnings).toEqual(['A gradient or patterned brush of the sheet is not represented in the W2D stream.']);
  });
});

describe('DWG / DWS / DWT / DGN -> DWFx and DWF via existing CAD readers', () => {
  const missingDwg2dxf = skipUnless('dwg2dxf', getOracleToolPath('dwg2dxf') !== null);
  it.skipIf(missingDwg2dxf)('converts real DWT/DWS (DWG container) to DWFx and DWF', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'autocad-mcp-iso-a3-mech.dwt');
    const dwfx = await convertFile(bytes, 'dwt', 'dwfx', {}, 'mech.dwt');
    expect(dwfx.mimeType).toBe('model/vnd.dwfx+xps');
    expect((await readDwfDocument(dwfx.buffer, 'mech.dwfx')).kind).toBe('dwfx');

    const dwf = await convertFile(bytes, 'dws', 'dwf', {}, 'mech.dws');
    expect(dwf.mimeType).toBe('drawing/x-dwf');
    expect((await readDwfDocument(dwf.buffer, 'mech.dwf')).kind).toBe('dwf_package');
  }, TIMEOUT_MS);
});

describe('fail-closed error handling and security limits', () => {
  const emptyDrawing: DxfDrawing = { strokes: [], texts: [], extents: { minX: 0, minY: 0, maxX: 0, maxY: 0 } };

  it('refuses empty drawings and empty sheet iterables', async () => {
    const errDwfx = await dxfDrawingToDwfx(emptyDrawing, 'empty').catch((e: unknown) => e);
    expect(errDwfx).toBeInstanceOf(CadGeometryError);
    expect((errDwfx as Error).message).toBe('Cannot write DWFx: drawing contains no geometry or text.');

    const errDwf = await dxfDrawingToDwf(emptyDrawing, 'empty').catch((e: unknown) => e);
    expect(errDwf).toBeInstanceOf(CadGeometryError);
    expect((errDwf as Error).message).toBe('Cannot write DWF: drawing contains no geometry or text.');

    const errSheetsDwfx = await sheetsToDwfx([], 'empty').catch((e: unknown) => e);
    expect(errSheetsDwfx).toBeInstanceOf(UnprocessableCadInputError);
    expect((errSheetsDwfx as Error).message).toBe('Cannot write DWFx: source contains no 2D sheet.');

    const errSheetsDwf = await sheetsToDwf([]).catch((e: unknown) => e);
    expect(errSheetsDwf).toBeInstanceOf(UnprocessableCadInputError);
    expect((errSheetsDwf as Error).message).toBe('Cannot write DWF: source contains no 2D sheet.');
  });

  it('refuses non-finite coordinates, radii, and degenerate drawings fail-closed', async () => {
    const nanDrawing: DxfDrawing = {
      strokes: [{ kind: 'line', a: [0, 0], b: [Number.NaN, 10] }],
      texts: [],
      extents: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
    };
    const errDwfx = await dxfDrawingToDwfx(nanDrawing, 'nan').catch((e: unknown) => e);
    expect(errDwfx).toBeInstanceOf(CadGeometryError);
    expect((errDwfx as Error).message).toBe('Cannot write DWFx geometry with non-finite coordinates.');

    const errDwf = await dxfDrawingToDwf(nanDrawing, 'nan').catch((e: unknown) => e);
    expect(errDwf).toBeInstanceOf(CadGeometryError);
    expect((errDwf as Error).message).toBe('Cannot write W2D coordinate: value is not finite.');

    const infRadiusDrawing: DxfDrawing = {
      strokes: [{ kind: 'circle', centre: [50, 50], radius: Number.POSITIVE_INFINITY }],
      texts: [],
      extents: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
    };
    await expect(dxfDrawingToDwfx(infRadiusDrawing, 'inf')).rejects.toBeInstanceOf(CadGeometryError);
    await expect(dxfDrawingToDwf(infRadiusDrawing, 'inf')).rejects.toBeInstanceOf(CadGeometryError);

    const degenerateDrawing: DxfDrawing = {
      strokes: [{ kind: 'circle', centre: [50, 50], radius: 0 }],
      texts: [],
      extents: { minX: 50, minY: 50, maxX: 50, maxY: 50 },
    };
    await expect(dxfDrawingToDwfx(degenerateDrawing, 'deg')).rejects.toBeInstanceOf(CadGeometryError);
    await expect(dxfDrawingToDwf(degenerateDrawing, 'deg')).rejects.toBeInstanceOf(CadGeometryError);
  });

  it('refuses sheet counts exceeding MAX_DWFX_SHEETS and MAX_DWF_SHEETS', async () => {
    const blankSheet: NormalizedSheet = {
      sectionIndex: 0,
      name: 'S',
      title: 'S',
      plotOrder: 1,
      units: 'mm',
      paperBounds: [0, 0, 100, 100],
      clip: null,
      contentBounds: [0, 0, 100, 100],
      contentShift: null,
      backgroundColor: [255, 255, 255],
      entities: [],
      markupEntities: [],
    };
    async function* tooMany(limit: number): AsyncGenerator<NormalizedSheet> {
      for (let i = 0; i <= limit; i += 1) yield blankSheet;
    }
    const errDwfx = await sheetsToDwfx(tooMany(MAX_DWFX_SHEETS), 'many').catch((e: unknown) => e);
    expect(errDwfx).toBeInstanceOf(CadExpansionLimitError);
    expect((errDwfx as Error).message).toBe(`DWFx output exceeds the ${MAX_DWFX_SHEETS}-sheet limit.`);

    const errDwf = await sheetsToDwf(tooMany(MAX_DWF_SHEETS)).catch((e: unknown) => e);
    expect(errDwf).toBeInstanceOf(CadExpansionLimitError);
    expect((errDwf as Error).message).toBe(`DWF output exceeds the ${MAX_DWF_SHEETS}-sheet limit.`);
  });

  it('refuses drawings exceeding MAX_DWF_W2D_ENTITIES or MAX_DWFX_PATH_SEGMENTS', async () => {
    const overEntities: DxfDrawing = {
      strokes: Array.from({ length: MAX_DWF_W2D_ENTITIES + 1 }, () => ({ kind: 'line' as const, a: [0, 0] as const, b: [1, 1] as const })),
      texts: [],
      extents: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
    };
    await expect(dxfDrawingToDwf(overEntities, 'huge')).rejects.toBeInstanceOf(CadExpansionLimitError);

    const parsed = parseDxfDrawing(LINES_ONLY_DXF.toString('utf-8'));
    const hugePoly: DxfDrawing = {
      strokes: [
        ...parsed.strokes,
        { kind: 'poly', closed: false, points: Array.from({ length: 1_000_001 }, () => [0, 0] as const) },
        ...Array.from({ length: 10 }, () => ({ kind: 'poly' as const, closed: false, points: Array.from({ length: 1_000_001 }, () => [0, 0] as const) })),
      ],
      texts: [],
      extents: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
    };
    expect(hugePoly.strokes.length).toBeGreaterThan(10);
    expect(MAX_DWFX_PATH_SEGMENTS).toBe(10_000_000);
    await expect(dxfDrawingToDwfx(hugePoly, 'huge')).rejects.toBeInstanceOf(CadExpansionLimitError);
  }, TIMEOUT_MS);

  it('uses only GhostXPS devices compiled by scripts/install-ghostxps.sh (--with-drivers=PS)', () => {
    // Hardened CI/worker gxps (scripts/install-ghostxps.sh --with-drivers=PS) omits png16m, and fpng writes
    // non-standard streams that libpng rejects; render via pdfwrite + pdftoppm instead.
    const ALLOWED_GXPS_DEVICES = new Set(['bbox', 'eps2write', 'pdfwrite', 'ps2write', 'txtwrite', 'nullpage']);
    const repoRoot = path.resolve(__dirname, '..');
    const bad: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(?:ts|tsx|mjs|cjs)$/.test(entry.name)) continue;
        const source = fs.readFileSync(full, 'utf8');
        if (!source.includes('gxps') || !source.includes('-sDEVICE=')) continue;
        for (const match of source.matchAll(/\bgxps\b[^\n;]*-sDEVICE=([A-Za-z0-9_]+)/g)) {
          const device = match[1];
          if (!ALLOWED_GXPS_DEVICES.has(device)) {
            bad.push(`${path.relative(repoRoot, full)}: -sDEVICE=${device}`);
          }
        }
      }
    };
    walk(path.join(repoRoot, 'src'));
    walk(path.join(repoRoot, 'tests'));
    expect(bad).toEqual([]);
  });
});
