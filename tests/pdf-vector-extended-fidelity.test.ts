import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PDFDict, PDFDocument, PDFName, PDFNumber, StandardFonts } from 'pdf-lib';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { documentToDocx } from '../src/lib/conversions/document-model/docx';
import { shapeProperties, wordShapeAnchor } from '../src/lib/conversions/document-model/shape-xml';
import { pdfToPptx } from '../src/lib/conversions/office/pdf-pptx';
import { readPdfDocument } from '../src/lib/conversions/pdf-text-document';
import { analyzePdfPagesInProcess } from '../src/lib/conversions/pdf-text-geometry';
import { attachDropShadows, isValidDropShadow, resolveTilingPattern, tilingPatternOperand } from '../src/lib/conversions/pdf-text-pattern';
import { radialShadingGradient, resolveShadingGradient } from '../src/lib/conversions/pdf-text-shading';
import { PDF_CONTENT_MAX_GRADIENT_STOPS, type PdfContentImage, type PdfContentShape } from '../src/lib/conversions/pdf-text-types';
import { requireOracleTool } from './helpers/differential-oracle';
import { oracleTest } from './helpers/oracle-test';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function validateXmlZip(buffer: Buffer, prefix: string): Promise<void> {
  const zip = await JSZip.loadAsync(buffer);
  const xmlEntries = Object.keys(zip.files).filter((name) => !zip.files[name].dir && /\.(xml|rels)$/.test(name));
  expect(xmlEntries.length).toBeGreaterThan(0);
  const dir = makeTempDir(prefix);
  for (const entry of xmlEntries) {
    const filePath = path.join(dir, entry.replace(/\//g, '_'));
    fs.writeFileSync(filePath, await zip.file(entry)!.async('nodebuffer'));
    execFileSync(requireOracleTool('xmllint'), ['--noout', filePath]);
  }
}

interface RenderedPage {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
  pixelAt: (x: number, y: number) => [number, number, number];
}

async function renderOfficeViaLibreOffice(buffer: Buffer, ext: 'docx' | 'pptx', prefix: string): Promise<RenderedPage[]> {
  const dir = makeTempDir(prefix);
  const inputFile = path.join(dir, `in.${ext}`);
  fs.writeFileSync(inputFile, buffer);
  execFileSync(
    requireOracleTool('soffice'),
    ['--headless', `-env:UserInstallation=file://${path.join(dir, 'profile')}`, '--convert-to', 'pdf', '--outdir', dir, inputFile],
    { timeout: 60_000, stdio: 'ignore' }
  );
  execFileSync(requireOracleTool('pdftoppm'), ['-png', '-r', '72', path.join(dir, 'in.pdf'), path.join(dir, 'page')]);
  const pngs = fs
    .readdirSync(dir)
    .filter((f) => /^page-\d+\.png$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const pages: RenderedPage[] = [];
  for (const png of pngs) {
    const { data, info } = await sharp(path.join(dir, png)).raw().toBuffer({ resolveWithObject: true });
    pages.push({
      data,
      width: info.width,
      height: info.height,
      channels: info.channels,
      pixelAt(x: number, y: number): [number, number, number] {
        const cx = Math.max(0, Math.min(info.width - 1, Math.round(x)));
        const cy = Math.max(0, Math.min(info.height - 1, Math.round(y)));
        const off = (cy * info.width + cx) * info.channels;
        return [data[off], data[off + 1], data[off + 2]];
      },
    });
  }
  return pages;
}

async function solidPng(width: number, height: number, r: number, g: number, b: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

async function pdfWithPages(
  specs: Array<{
    width?: number;
    height?: number;
    build: (ctx: PDFDocument['context'], resources: PDFDict, fontRef: unknown, doc: PDFDocument) => string | Promise<string>;
  }>
): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const spec of specs) {
    const page = doc.addPage([spec.width ?? 600, spec.height ?? 800]);
    const resources = doc.context.obj({
      Font: doc.context.obj({ F0: font.ref }),
    });
    page.node.set(PDFName.of('Resources'), resources);
    const streamText = await spec.build(doc.context, resources, font.ref, doc);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(Buffer.from(streamText, 'ascii'))));
  }
  return Buffer.from(await doc.save());
}

describe('Extended PDF vector features in PPTX and DOCX (entry 489)', () => {
  describe('1. Radial shadings', () => {
    it('resolves centered, off-center, reversed, and non-extended radial shadings and rejects malformed inputs fail-closed', () => {
      const box = { x0: 100, y0: 100, x1: 300, y1: 300 };
      const identity = (p: { x: number; y: number }) => p;

      // Centered radial shading: red core -> blue edge.
      const centered = radialShadingGradient(
        ['RadialAxial', 'radial', null, [[0, '#ff0000'], [1, '#0000ff']], [200, 200], [200, 200], 0, 100],
        box,
        identity,
        1
      );
      expect(centered?.kind).toBe('gradient');
      if (centered?.kind === 'gradient' && centered.gradient.kind === 'radial') {
        expect(centered.gradient.fx).toBeCloseTo(0.5, 3);
        expect(centered.gradient.fy).toBeCloseTo(0.5, 3);
        expect(centered.gradient.stops[0].color).toBe(0xff0000);
        expect(centered.gradient.stops[centered.gradient.stops.length - 1].color).toBe(0x0000ff);
      }

      // Off-center focus + reversed radii (r0 > r1): inner color comes from p1 (t=1), focus maps to (0.25, 0.25).
      const reversed = radialShadingGradient(
        ['RadialAxial', 'radial', null, [[0, '#00ff00'], [1, '#ff00ff']], [150, 150], [150, 150], 100, 10],
        box,
        identity,
        1
      );
      expect(reversed?.kind).toBe('gradient');
      if (reversed?.kind === 'gradient' && reversed.gradient.kind === 'radial') {
        expect(reversed.gradient.fx).toBeCloseTo(0.25, 3);
        expect(reversed.gradient.fy).toBeCloseTo(0.25, 3);
        expect(reversed.gradient.stops[0].color).toBe(0xff00ff);
        expect(reversed.gradient.stops[reversed.gradient.stops.length - 1].color).toBe(0x00ff00);
      }

      // Non-extended outer ring (pdfjs appends 'transparent' stop when Extend[1] = false) fades sharply outside rOut.
      const unextended = radialShadingGradient(
        ['RadialAxial', 'radial', null, [[0, '#ff0000'], [0.9999, '#ffff00'], [1, 'transparent']], [200, 200], [200, 200], 0, 60],
        box,
        identity,
        1
      );
      expect(unextended?.kind).toBe('gradient');
      if (unextended?.kind === 'gradient' && unextended.gradient.kind === 'radial') {
        const last = unextended.gradient.stops[unextended.gradient.stops.length - 1];
        expect(last.alpha).toBe(0);
        expect(unextended.gradient.stops.some((s) => s.alpha === 0 && s.pos < 1)).toBe(true);
      }

      // Out-of-range extended radial shading collapses cleanly to outer solid colour.
      const outOfRange = radialShadingGradient(
        ['RadialAxial', 'radial', null, [[0, '#ff0000'], [1, '#112233']], [500, 500], [500, 500], 0, 50],
        box,
        identity,
        1
      );
      expect(outOfRange).toEqual({ kind: 'solid', color: 0x112233, alpha: 1 });

      // Stop decimation stays bounded at PDF_CONTENT_MAX_GRADIENT_STOPS.
      const manyStops = Array.from({ length: 80 }, (_, i) => [i / 79, i % 2 === 0 ? '#112233' : '#ccddee']);
      const decimated = resolveShadingGradient(
        ['RadialAxial', 'radial', null, manyStops, [200, 200], [200, 200], 0, 100],
        box,
        identity,
        1
      );
      expect(decimated?.kind).toBe('gradient');
      if (decimated?.kind === 'gradient' && decimated.gradient.kind === 'radial') {
        expect(decimated.gradient.stops.length).toBeLessThanOrEqual(PDF_CONTENT_MAX_GRADIENT_STOPS);
      }

      // Fail-closed malformed inputs: NaN/Infinity/negative radii/zero box/thin 2pt bar/non-array stops.
      expect(radialShadingGradient(['RadialAxial', 'radial', null, [[0, '#000'], [1, '#fff']], [NaN, 0], [0, 0], 0, 50], box, identity, 1)).toBeNull();
      expect(radialShadingGradient(['RadialAxial', 'radial', null, [[0, '#000'], [1, '#fff']], [200, 200], [200, 200], -5, 50], box, identity, 1)).toBeNull();
      expect(radialShadingGradient(['RadialAxial', 'radial', null, [[0, '#000'], [1, '#fff']], [200, 200], [200, 200], 0, Infinity], box, identity, 1)).toBeNull();
      expect(radialShadingGradient(['RadialAxial', 'radial', null, [[0, '#000'], [1, '#fff']], [200, 200], [200, 200], 0, 50], { x0: 0, y0: 0, x1: 100, y1: 2 }, identity, 1)).toBeNull();
      expect(radialShadingGradient(['RadialAxial', 'radial', null, [[0, '#000'], [1, '#fff']], [200, 200], [200, 200], 0, 50], box, identity, 0)).toBeNull();
    });

    it('carries PDF Type 3 radial shading (via sh and PatternType 2) into PPTX and DOCX circle gradFill', async () => {
      const pdf = await pdfWithPages([
        {
          build: (ctx, resources) => {
            const fn = ctx.obj({
              FunctionType: 2,
              Domain: ctx.obj([0, 1]),
              C0: ctx.obj([0.9, 0.1, 0.1]),
              C1: ctx.obj([0.1, 0.2, 0.85]),
              N: PDFNumber.of(1),
            });
            const sh = ctx.obj({
              ShadingType: 3,
              ColorSpace: PDFName.of('DeviceRGB'),
              Coords: ctx.obj([160, 620, 0, 160, 620, 80]),
              Domain: ctx.obj([0, 1]),
              Extend: ctx.obj([true, true]),
              Function: ctx.register(fn),
            });
            const shRef = ctx.register(sh);
            const pat = ctx.obj({
              Type: PDFName.of('Pattern'),
              PatternType: PDFNumber.of(2),
              Shading: shRef,
              Matrix: ctx.obj([1, 0, 0, 1, 230, 0]),
            });
            resources.set(PDFName.of('Shading'), ctx.obj({ RAD1: shRef }));
            resources.set(PDFName.of('Pattern'), ctx.obj({ RPAT: ctx.register(pat) }));
            return [
              'BT /F0 12 Tf 50 760 Td (Radial shading test) Tj ET',
              'q 80 540 160 160 re W n /RAD1 sh Q',
              'q /Pattern cs /RPAT scn 320 540 140 140 re f Q',
            ].join('\n');
          },
        },
      ]);

      const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: false, colour: true });
      const radials = extracted.content[0].shapes?.filter((s) => s.gradient?.kind === 'radial') ?? [];
      expect(radials).toHaveLength(2);
      expect(radials[0].gradient?.kind).toBe('radial');

      const pptx = await pdfToPptx(pdf, {}, 'radial');
      const slideXml = await (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
      expect(slideXml.match(/<a:path path="circle">/g)?.length).toBe(2);
      expect(slideXml).toContain('<a:fillToRect ');

      const { extracted: docModel } = await readPdfDocument(pdf, { images: false, colour: true, pages: true });
      const docx = await documentToDocx(docModel.model);
      const docXml = await (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
      expect(docXml.match(/<a:path path="circle">/g)?.length).toBe(2);
    });
  });

  describe('2. Tiling patterns', () => {
    it('classifies coloured/uncoloured hatches, grids, checkerboards, 1bpp image masks, and solid tiles while rejecting malformed inputs fail-closed', () => {
      const vpFlip = (p: { x: number; y: number }) => ({ x: p.x, y: 800 - p.y });

      // 1bpp image mask (width=4, height=4 -> packedBytes=4, same as total/4): 25% painted (0-bits) -> pct25.
      // Row 0: 0b0111_1111 (1 zero bit out of 4), Row 1..3: 0b0111_1111 -> 4/16 = 0.25.
      const maskRef = tilingPatternOperand([
        'TilingPattern',
        '#2255aa',
        { fnArray: [OPS.paintImageMaskXObject], argsArray: [[{ width: 4, height: 4, data: new Uint8Array([0x7f, 0x7f, 0x7f, 0x7f]) }]] },
        [1, 0, 0, 1, 0, 0],
        [0, 0, 4, 4],
        4,
        4,
        2,
      ]);
      expect(maskRef).not.toBeNull();
      const maskResolved = resolveTilingPattern(maskRef!, OPS as unknown as Record<string, number>, vpFlip, 1);
      expect(maskResolved).toEqual({
        kind: 'pattern',
        pattern: { preset: 'pct25', fgColor: 0x2255aa },
      });

      // Coloured diagonal hatch over yellow tile background.
      // In PDF space y goes up: (0,0)->(8,8) flips under vpFlip to (0,800)->(8,792) (dx>0, dy<0 => upDiag).
      const diagRef = tilingPatternOperand([
        'TilingPattern',
        null,
        {
          fnArray: [OPS.setFillRGBColor, OPS.constructPath, OPS.setStrokeRGBColor, OPS.setLineWidth, OPS.constructPath],
          argsArray: [
            ['#ffff00'],
            [OPS.fill, [new Float32Array([0, 0, 0, 1, 8, 0, 1, 8, 8, 1, 0, 8, 4])]],
            ['#cc0000'],
            [1],
            [OPS.stroke, [new Float32Array([0, 0, 0, 1, 8, 8])]],
          ],
        },
        [1, 0, 0, 1, 0, 0],
        [0, 0, 8, 8],
        8,
        8,
        1,
      ]);
      expect(diagRef).not.toBeNull();
      const diagResolved = resolveTilingPattern(diagRef!, OPS as unknown as Record<string, number>, vpFlip, 0.8);
      expect(diagResolved).toEqual({
        kind: 'pattern',
        pattern: { preset: 'ltUpDiag', fgColor: 0xcc0000, bgColor: 0xffff00, fgAlpha: 0.8 },
      });

      // Full-cell solid tile collapses cleanly to a solid fill.
      const solidRef = tilingPatternOperand([
        'TilingPattern',
        null,
        {
          fnArray: [OPS.setFillRGBColor, OPS.constructPath],
          argsArray: [['#114488'], [OPS.fill, [new Float32Array([0, 0, 0, 1, 10, 0, 1, 10, 10, 1, 0, 10, 4])]]],
        },
        [1, 0, 0, 1, 0, 0],
        [0, 0, 10, 10],
        10,
        10,
        1,
      ]);
      expect(resolveTilingPattern(solidRef!, OPS as unknown as Record<string, number>, vpFlip, 1)).toEqual({
        kind: 'solid',
        color: 0x114488,
        alpha: 1,
      });

      // Adversarial / fail-closed rejections: >256 ops, zero/huge step, inverted bbox, bad paintType, missing uncoloured colour.
      const hugeOps = { fnArray: Array(257).fill(OPS.save), argsArray: Array(257).fill([]) };
      expect(tilingPatternOperand(['TilingPattern', '#000', hugeOps, [1, 0, 0, 1, 0, 0], [0, 0, 8, 8], 8, 8, 2])).toBeNull();
      expect(tilingPatternOperand(['TilingPattern', '#000', { fnArray: [OPS.save], argsArray: [[]] }, [1, 0, 0, 1, 0, 0], [0, 0, 8, 8], 0, 8, 2])).toBeNull();
      expect(tilingPatternOperand(['TilingPattern', '#000', { fnArray: [OPS.save], argsArray: [[]] }, [1, 0, 0, 1, 0, 0], [0, 0, 8, 8], 99_999, 8, 2])).toBeNull();
      expect(tilingPatternOperand(['TilingPattern', '#000', { fnArray: [OPS.save], argsArray: [[]] }, [1, 0, 0, 1, 0, 0], [8, 0, 2, 8], 8, 8, 2])).toBeNull();
      expect(tilingPatternOperand(['TilingPattern', null, { fnArray: [OPS.save], argsArray: [[]] }, [1, 0, 0, 1, 0, 0], [0, 0, 8, 8], 8, 8, 2])).toBeNull();
      expect(tilingPatternOperand(['TilingPattern', null, { fnArray: [OPS.save], argsArray: [[]] }, [1, 0, 0, 1, 0, 0], [0, 0, 8, 8], 8, 8, 3])).toBeNull();
    });

    it('carries PDF Type 1 coloured and uncoloured tiling patterns into PPTX and DOCX <a:pattFill>', async () => {
      const pdf = await pdfWithPages([
        {
          build: (ctx, resources) => {
            // PaintType 1 (coloured): horizontal blue lines on transparent tile.
            const pat1Stream = ctx.flateStream('0 0.3 0.8 RG 2 w 0 5 m 10 5 l S', {
              Type: 'Pattern',
              PatternType: 1,
              PaintType: 1,
              TilingType: 1,
              BBox: [0, 0, 10, 10],
              XStep: 10,
              YStep: 10,
              Resources: {},
            });

            // PaintType 2 (uncoloured): grid lines coloured via Pattern color space at draw time.
            const pat2Stream = ctx.flateStream('1 w 0 6 m 12 6 l 6 0 m 6 12 l S', {
              Type: 'Pattern',
              PatternType: 1,
              PaintType: 2,
              TilingType: 1,
              BBox: [0, 0, 12, 12],
              XStep: 12,
              YStep: 12,
              Resources: {},
            });

            resources.set(PDFName.of('Pattern'), ctx.obj({ P1: ctx.register(pat1Stream), P2: ctx.register(pat2Stream) }));
            resources.set(PDFName.of('ColorSpace'), ctx.obj({ CSP: ctx.obj([PDFName.of('Pattern'), PDFName.of('DeviceRGB')]) }));
            return [
              'BT /F0 12 Tf 50 760 Td (Tiling pattern test) Tj ET',
              'q /Pattern cs /P1 scn 60 560 180 120 re f Q',
              'q /CSP cs 0.8 0.1 0.1 /P2 scn 300 560 180 120 re f Q',
            ].join('\n');
          },
        },
      ]);

      const extracted = await analyzePdfPagesInProcess(pdf, { geometry: 'none', content: true, images: false, colour: true });
      const patterned = extracted.content[0].shapes?.filter((s) => s.pattern !== undefined) ?? [];
      expect(patterned).toHaveLength(2);
      expect(patterned[0].pattern?.preset).toBe('ltHorz');
      expect(patterned[1].pattern?.preset).toBe('lgGrid');
      expect(patterned[1].pattern?.fgColor).toBe(0xcc1a1a);

      const pptx = await pdfToPptx(pdf, {}, 'tiling');
      const slideXml = await (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
      expect(slideXml).toContain('<a:pattFill prst="ltHorz">');
      expect(slideXml).toContain('<a:pattFill prst="lgGrid">');
      expect(slideXml).toContain('<a:srgbClr val="FFFFFF"><a:alpha val="0"/></a:srgbClr>');

      const { extracted: docModel } = await readPdfDocument(pdf, { images: false, colour: true, pages: true });
      const docx = await documentToDocx(docModel.model);
      const docXml = await (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
      expect(docXml).toContain('<a:pattFill prst="ltHorz">');
      expect(docXml).toContain('<a:pattFill prst="lgGrid">');
    });
  });

  describe('3. Drop shadows (vector offset pairs and soft-mask groups)', () => {
    it('pairs offset dark/translucent rect & path shadows and soft-mask shadows onto shapes and images while rejecting non-shadows and invalid bounds', () => {
      const shapes: PdfContentShape[] = [
        // Valid offset shadow behind card rect.
        { kind: 'rect', x0: 106, y0: 108, x1: 256, y1: 188, fill: 0x000000, alpha: 0.35, z: 1 },
        { kind: 'rect', x0: 100, y0: 100, x1: 250, y1: 180, fill: 0xffffff, stroke: 0x333333, strokeWidth: 1, z: 2 },
        // Negative case: identical opaque color (not a shadow!).
        { kind: 'rect', x0: 306, y0: 106, x1: 406, y1: 186, fill: 0x222222, z: 3 },
        { kind: 'rect', x0: 300, y0: 100, x1: 400, y1: 180, fill: 0x222222, z: 4 },
        // Valid shifted curved path shadow.
        { kind: 'path', x0: 104, y0: 304, x1: 204, y1: 384, path: [0, 104, 304, 1, 204, 304, 1, 154, 384, 4], fill: 0x111111, alpha: 0.4, z: 5 },
        { kind: 'path', x0: 100, y0: 300, x1: 200, y1: 380, path: [0, 100, 300, 1, 200, 300, 1, 150, 380, 4], fill: 0xe65100, z: 6 },
      ];
      const images: PdfContentImage[] = [{ x: 300, y: 300, width: 120, height: 90, pixelWidth: 120, pixelHeight: 90, z: 10 }];
      attachDropShadows(shapes, images, [
        { box: { x0: 302, y0: 304, x1: 430, y1: 402 }, color: 0x0e3692, alpha: 0.5, z: 9 },
      ]);

      // Consumed the two shadow shapes (rect & path), kept the two identical-color non-shadows.
      expect(shapes).toHaveLength(4);
      expect(shapes[0].fill).toBe(0xffffff);
      expect(shapes[0].shadow).toEqual({ color: 0x000000, alpha: 0.35, distPt: 10, dirDeg: 53.13, blurPt: 0 });
      expect(shapes[1].shadow).toBeUndefined();
      expect(shapes[2].shadow).toBeUndefined();
      expect(shapes[3].fill).toBe(0xe65100);
      expect(shapes[3].shadow?.distPt).toBeCloseTo(Math.hypot(4, 4), 1);

      // Soft-mask shadow attached onto the following overlapping image.
      expect(images[0].shadow).toBeDefined();
      expect(images[0].shadow?.color).toBe(0x0e3692);
      expect(images[0].shadow?.alpha).toBe(0.5);
      expect(images[0].shadow?.blurPt).toBeGreaterThan(0);

      // Validation rejects malformed shadow values fail-closed.
      expect(isValidDropShadow({ color: '000000', alpha: 0.4, distPt: 5, dirDeg: 45, blurPt: 4 })).toBe(true);
      expect(isValidDropShadow({ color: 'ZZZZZZ', alpha: 0.4, distPt: 5, dirDeg: 45, blurPt: 4 })).toBe(false);
      expect(isValidDropShadow({ color: '000000', alpha: 0, distPt: 5, dirDeg: 45, blurPt: 4 })).toBe(false);
      expect(isValidDropShadow({ color: '000000', alpha: 0.4, distPt: 200, dirDeg: 45, blurPt: 4 })).toBe(false);
      expect(isValidDropShadow({ color: '000000', alpha: 0.4, distPt: 5, dirDeg: NaN, blurPt: 4 })).toBe(false);

      // shapeProperties and wordShapeAnchor both omit malformed shadows fail-closed.
      const emuScale = { x: (v: number) => Math.round(v * 12700), y: (v: number) => Math.round(v * 12700), length: (v: number) => Math.round(v * 12700) };
      const xml = shapeProperties(
        { kind: 'rect', x0: 0, y0: 0, x1: 50, y1: 50, fill: 0xffffff, z: 1, shadow: { color: 0x000000, alpha: 2, distPt: 999, dirDeg: 0, blurPt: 0 } },
        emuScale
      );
      expect(xml).not.toContain('outerShdw');
      const anchorXml = wordShapeAnchor(
        { kind: 'rect', x: 0, y: 0, width: 50, height: 50, fill: 'FFFFFF', shadow: { color: 'BAD', alpha: 0.5, distPt: 5, dirDeg: 45, blurPt: 2 } },
        1
      );
      expect(anchorXml).not.toContain('outerShdw');
      expect(anchorXml).toContain('<wp:effectExtent l="0" t="0" r="0" b="0"/>');
    });

    it('extracts vector offset and soft-mask drop shadows from PDFs onto shapes and images in PPTX and DOCX with effectExtent', async () => {
      const pngBytes = await solidPng(60, 45, 25, 118, 210);
      const pdf = await pdfWithPages([
        {
          build: async (ctx, resources, _fontRef, doc) => {
            const img = await doc.embedPng(pngBytes);
            const gsShadow = ctx.obj({ Type: 'ExtGState', ca: 0.4 });
            // Real PDF Luminosity SMask (mirrors Illustrator/InDesign drop-shadow idiom).
            const maskForm = ctx.flateStream('0.5 g 0 0 120 90 re f', {
              Type: 'XObject',
              Subtype: 'Form',
              BBox: [0, 0, 120, 90],
              Group: { S: 'Transparency', CS: 'DeviceGray' },
            });
            const gsSmask = ctx.obj({
              Type: 'ExtGState',
              ca: 0.5,
              SMask: ctx.obj({ Type: PDFName.of('Mask'), S: PDFName.of('Luminosity'), G: ctx.register(maskForm) }),
            });
            resources.set(PDFName.of('ExtGState'), ctx.obj({ GSH: ctx.register(gsShadow), GSM: ctx.register(gsSmask) }));
            resources.set(PDFName.of('XObject'), ctx.obj({ IM1: img.ref }));
            return [
              'BT /F0 12 Tf 50 760 Td (Drop shadow test) Tj ET',
              // Offset vector shadow + foreground card
              'q /GSH gs 0 0 0 rg 106 592 160 80 re f Q',
              'q 0.95 0.96 0.98 rg 0.2 0.2 0.2 RG 1 w 100 600 160 80 re B Q',
              // Soft-mask shadow behind image
              'q /GSM gs 0.05 0.1 0.3 rg 324 584 128 98 re f Q',
              'q 120 0 0 90 320 590 cm /IM1 Do Q',
            ].join('\n');
          },
        },
      ]);

      const pptx = await pdfToPptx(pdf, {}, 'shadows');
      const slideXml = await (await JSZip.loadAsync(pptx)).file('ppt/slides/slide1.xml')!.async('string');
      expect(slideXml.match(/<a:outerShdw\b/g)?.length).toBeGreaterThanOrEqual(2);

      const { extracted: docModel } = await readPdfDocument(pdf, { images: true, colour: true, pages: true });
      const docx = await documentToDocx(docModel.model);
      const docXml = await (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
      expect(docXml.match(/<a:outerShdw\b/g)?.length).toBeGreaterThanOrEqual(2);
      expect(docXml).toMatch(/<wp:effectExtent l="[1-9]\d*" t="[1-9]\d*" r="[1-9]\d*" b="[1-9]\d*"\/>/);
    });
  });

  describe('4 & 5. Running header/footer shapes and per-page / uniform backgrounds in Word', () => {
    it('carries recurring header/footer shapes into header1.xml/footer1.xml without duplicating in body and omits them on cover pages', async () => {
      const makePage = (cover: boolean, pageNum: number) => ({
        build: () => {
          const lines = [`BT /F0 12 Tf 72 640 Td (Body paragraph on page ${pageNum} describing the quarterly schedule in full detail.) Tj ET`];
          if (!cover) {
            // Dark navy running header bar at y=16..44 (top-down), white header title inside it, plus footer accent rule at y=766.
            lines.unshift(
              'q 0.05 0.28 0.63 rg 36 756 528 28 re f Q',
              'q 1 1 1 rg BT /F0 11 Tf 48 766 Td (Quarterly Engineering Report) Tj ET Q',
              'q 0.6 0.1 0.1 RG 2 w 36 34 m 564 34 l S Q',
              `q 0.2 0.2 0.2 rg BT /F0 10 Tf 48 18 Td (Confidential Page ${pageNum}) Tj ET Q`
            );
          } else {
            lines.unshift('BT /F0 20 Tf 72 700 Td (Cover Title Page) Tj ET');
          }
          return lines.join('\n');
        },
      });
      const pdf = await pdfWithPages([makePage(true, 1), makePage(false, 2), makePage(false, 3)]);
      const { extracted } = await readPdfDocument(pdf, { images: false, colour: true, pages: true });
      expect(extracted.model.pageHeaderShapes?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(extracted.model.pageFooterShapes?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(extracted.model.sections[0].omitsHeader).toBe(true);
      expect(extracted.model.sections[1].omitsHeader).toBeUndefined();

      const docx = await documentToDocx(extracted.model);
      const zip = await JSZip.loadAsync(docx);
      const headerXml = await zip.file('word/header1.xml')!.async('string');
      const footerXml = await zip.file('word/footer1.xml')!.async('string');
      const docXml = await zip.file('word/document.xml')!.async('string');
      expect(headerXml).toContain('val="0D47A1"');
      expect(headerXml).toContain('w:val="FFFFFF"');
      expect(headerXml).toContain('xmlns:wps=');
      expect(footerXml).toContain('val="991A1A"');
      expect(footerXml).toContain('xmlns:wps=');
      // Carried header/footer shapes must NOT be duplicated in body document.xml.
      expect(docXml).not.toContain('val="0D47A1"');
      expect(docXml).not.toContain('val="991A1A"');
    });

    it('emits per-page solid and gradient backgrounds without paragraph shading strips, and uses w:background when all pages share one solid colour', async () => {
      // A: Varying per-page backgrounds (p1 navy dark + white text, p2 white + black text, p3 teal + running header).
      const varyingPdf = await pdfWithPages([
        {
          build: () =>
            [
              'q 0.05 0.28 0.63 rg 0 0 600 800 re f Q',
              'q 1 1 1 rg BT /F0 18 Tf 72 680 Td (Dark Cover Heading) Tj ET Q',
              'q 1 1 1 rg BT /F0 12 Tf 72 640 Td (White text stays legible on dark navy cover background.) Tj ET Q',
            ].join('\n'),
        },
        {
          build: () =>
            [
              'q 0.05 0.28 0.63 RG 1.5 w 36 764 m 564 764 l S Q',
              'q 0 0 0 rg BT /F0 10 Tf 48 772 Td (Running Header Line) Tj ET Q',
              'q 0 0 0 rg BT /F0 12 Tf 72 660 Td (Second page sits on plain white paper with black body text.) Tj ET Q',
            ].join('\n'),
        },
        {
          build: () =>
            [
              'q 0.2 0.8 0.8 rg 0 0 600 800 re f Q',
              'q 0.05 0.28 0.63 RG 1.5 w 36 764 m 564 764 l S Q',
              'q 0 0 0 rg BT /F0 10 Tf 48 772 Td (Running Header Line) Tj ET Q',
              'q 0 0 0 rg BT /F0 12 Tf 72 660 Td (Third page carries a per-page cyan background behind the running header.) Tj ET Q',
            ].join('\n'),
        },
      ]);
      const { extracted: varModel } = await readPdfDocument(varyingPdf, { images: false, colour: true, pages: true });
      expect(varModel.model.sections[0].background?.fill).toBe('0D47A1');
      expect(varModel.model.sections[1].background).toBeUndefined();
      expect(varModel.model.sections[2].background?.fill).toBe('33CCCC');

      const varDocx = await documentToDocx(varModel.model);
      const varZip = await JSZip.loadAsync(varDocx);
      const varDocXml = await varZip.file('word/document.xml')!.async('string');
      expect(varDocXml).not.toContain('<w:background ');
      // Dark background must NOT leak into paragraph <w:shd w:fill="0D47A1"/> strips, and white text must stay FFFFFF.
      expect(varDocXml).not.toContain('w:fill="0D47A1"');
      expect(varDocXml).not.toContain('w:fill="33CCCC"');
      expect(varDocXml).toContain('w:val="FFFFFF"');
      // Page 3 has both a running header and a per-page background, so its background lives in headerBg1.xml behind the header rule.
      const headerBg1 = await varZip.file('word/headerBg1.xml')?.async('string');
      expect(headerBg1).toBeDefined();
      expect(headerBg1!).toContain('val="33CCCC"');
      expect(headerBg1!.indexOf('val="33CCCC"')).toBeLessThan(headerBg1!.indexOf('Running Header Line'));

      // B: Uniform solid full-page background across all pages -> <w:background w:color="..."/> + <w:displayBackgroundShape/>.
      const uniformPdf = await pdfWithPages([
        {
          build: () =>
            [
              'q 0.96 0.92 0.80 rg 0 0 600 800 re f Q',
              'q 0.1 0.1 0.1 rg BT /F0 12 Tf 72 680 Td (Uniform warm parchment page one.) Tj ET Q',
            ].join('\n'),
        },
        {
          build: () =>
            [
              'q 0.96 0.92 0.80 rg 0 0 600 800 re f Q',
              'q 0.1 0.1 0.1 rg BT /F0 12 Tf 72 680 Td (Uniform warm parchment page two.) Tj ET Q',
            ].join('\n'),
        },
      ]);
      const { extracted: uniModel } = await readPdfDocument(uniformPdf, { images: false, colour: true, pages: true });
      const uniDocx = await documentToDocx(uniModel.model);
      const uniZip = await JSZip.loadAsync(uniDocx);
      const uniDocXml = await uniZip.file('word/document.xml')!.async('string');
      const uniSettingsXml = await uniZip.file('word/settings.xml')!.async('string');
      expect(uniDocXml).toContain('<w:background w:color="F5EBCC"/>');
      expect(uniSettingsXml).toContain('<w:displayBackgroundShape/>');
    });
  });

  describe('6. False table grids over magazine photo columns', () => {
    it('suppresses stream and framed-lattice false tables over magazine photos while preserving real tables beside photos and over background strips', async () => {
      const photo = await solidPng(120, 120, 180, 90, 40);
      const bgStrip = await solidPng(560, 30, 220, 230, 240);

      // Page 1: Magazine photo gallery — two foreground photos with short labels aligned in columns (would falsely trigger a stream table).
      // Page 2: Framed magazine brochure box with rules around a large foreground photo + sparse/prose cells (would falsely trigger a lattice table).
      // Page 3: Positive controls — real 3x4 stream table below a non-overlapping photo AND real 3x4 lattice table over a full-width background strip.
      const pdf = await pdfWithPages([
        {
          build: async (ctx, resources, _fontRef, doc) => {
            const img = await doc.embedPng(photo);
            resources.set(PDFName.of('XObject'), ctx.obj({ PH1: img.ref }));
            return [
              'BT /F0 16 Tf 50 750 Td (Spring Architecture Showcase) Tj ET',
              // Two foreground photos spanning the middle of the aligned columns
              'q 160 0 0 180 60 500 cm /PH1 Do Q',
              'q 160 0 0 180 340 500 cm /PH1 Do Q',
              // Captions / overlapping callouts sitting across the photo band in aligned columns
              'BT /F0 10 Tf 60 660 Td (North Wing) Tj ET',
              'BT /F0 10 Tf 245 660 Td (Glass Atrium) Tj ET',
              'BT /F0 10 Tf 340 660 Td (East Courtyard) Tj ET',
              'BT /F0 10 Tf 60 620 Td (Timber Truss) Tj ET',
              'BT /F0 10 Tf 245 620 Td (Stone Plinth) Tj ET',
              'BT /F0 10 Tf 340 620 Td (Copper Roof) Tj ET',
              'BT /F0 10 Tf 60 580 Td (Cedar Louvers) Tj ET',
              'BT /F0 10 Tf 245 580 Td (Brick Arch) Tj ET',
              'BT /F0 10 Tf 340 580 Td (Slate Steps) Tj ET',
              'BT /F0 10 Tf 60 540 Td (Steel Canopy) Tj ET',
              'BT /F0 10 Tf 245 540 Td (Oak Gallery) Tj ET',
              'BT /F0 10 Tf 340 540 Td (Oak Terrace) Tj ET',
            ].join('\n');
          },
        },
        {
          build: async (ctx, resources, _fontRef, doc) => {
            const img = await doc.embedPng(photo);
            resources.set(PDFName.of('XObject'), ctx.obj({ PH2: img.ref }));
            return [
              // Ruled 3-column x 2-row magazine feature frame where col 1 holds a large photo and col 2 holds multi-line editorial prose
              'q 0.2 0.2 0.2 RG 1 w',
              '50 450 m 550 450 l 50 580 m 550 580 l 50 700 m 550 700 l',
              '50 450 m 50 700 l 240 450 m 240 700 l 420 450 m 420 700 l 550 450 m 550 700 l S Q',
              'q 170 0 0 210 60 470 cm /PH2 Do Q',
              'BT /F0 10 Tf 250 675 Td (The coastal pavilion blends) Tj ET',
              'BT /F0 10 Tf 250 658 Td (weathered cedar planks with) Tj ET',
              'BT /F0 10 Tf 250 641 Td (broad panoramic windows facing) Tj ET',
              'BT /F0 10 Tf 250 624 Td (the harbor and morning tide) Tj ET',
              'BT /F0 10 Tf 250 607 Td (throughout every changing season.) Tj ET',
              'BT /F0 10 Tf 430 675 Td (Photo credit) Tj ET',
            ].join('\n');
          },
        },
        {
          build: async (ctx, resources, _fontRef, doc) => {
            const img = await doc.embedPng(photo);
            const strip = await doc.embedPng(bgStrip);
            resources.set(PDFName.of('XObject'), ctx.obj({ PH3: img.ref, BG1: strip.ref }));
            return [
              // Non-overlapping photo at top of page
              'q 120 0 0 90 60 680 cm /PH3 Do Q',
              // Real ruled lattice table over a full-width background image strip (>=85% page width -> NOT a photo obstacle!)
              'q 550 0 0 26 25 584 cm /BG1 Do Q',
              'q 0.2 0.2 0.2 RG 1 w',
              '60 510 m 480 510 l 60 536 m 480 536 l 60 562 m 480 562 l 60 588 m 480 588 l 60 614 m 480 614 l',
              '60 510 m 60 614 l 200 510 m 200 614 l 340 510 m 340 614 l 480 510 m 480 614 l S Q',
              'BT /F0 10 Tf 1 0 0 1 70 596 Tm (Metric) Tj 1 0 0 1 210 596 Tm (Q1) Tj 1 0 0 1 350 596 Tm (Q2) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 570 Tm (Output) Tj 1 0 0 1 210 570 Tm (124) Tj 1 0 0 1 350 570 Tm (138) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 544 Tm (Yield) Tj 1 0 0 1 210 544 Tm (98.2) Tj 1 0 0 1 350 544 Tm (99.1) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 518 Tm (Cost) Tj 1 0 0 1 210 518 Tm (41.0) Tj 1 0 0 1 350 518 Tm (39.5) Tj ET',
              // Real unruled stream table well below the lattice table (non-overlapping with photo)
              'BT /F0 10 Tf 1 0 0 1 70 430 Tm (Region) Tj 1 0 0 1 210 430 Tm (Units) Tj 1 0 0 1 350 430 Tm (Share) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 410 Tm (North) Tj 1 0 0 1 210 410 Tm (420) Tj 1 0 0 1 350 410 Tm (34%) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 390 Tm (South) Tj 1 0 0 1 210 390 Tm (510) Tj 1 0 0 1 350 390 Tm (41%) Tj ET',
              'BT /F0 10 Tf 1 0 0 1 70 370 Tm (West) Tj 1 0 0 1 210 370 Tm (310) Tj 1 0 0 1 350 370 Tm (25%) Tj ET',
            ].join('\n');
          },
        },
      ]);

      const { extracted } = await readPdfDocument(pdf, { images: true, colour: true, pages: true });
      const tablesOn = (secIdx: number) => extracted.model.sections[secIdx].blocks.filter((b) => b.type === 'table');
      expect(tablesOn(0)).toHaveLength(0);
      expect(tablesOn(1)).toHaveLength(0);
      // Both positive-control tables on page 3 survive!
      expect(tablesOn(2)).toHaveLength(2);
      // Prose from rejected magazine frame on page 2 is preserved in normal paragraphs.
      const page2Text = JSON.stringify(extracted.model.sections[1].blocks);
      expect(page2Text).toContain('weathered cedar planks');
    });
  });

  oracleTest(
    'validates XML and renders radial gradients, tiling patterns, drop shadows, header shapes, and per-page/uniform Word backgrounds in LibreOffice',
    ['xmllint', 'soffice', 'pdftoppm'],
    async () => {
      // 1. Combined radial + tiling (over orange background to prove transparent bgClr) + drop shadow -> PPTX & DOCX.
      const vectorPdf = await pdfWithPages([
        {
          width: 400,
          height: 400,
          build: (ctx, resources) => {
            const fn = ctx.obj({
              FunctionType: 2,
              Domain: ctx.obj([0, 1]),
              C0: ctx.obj([1, 0, 0]),
              C1: ctx.obj([0, 0, 1]),
              N: PDFNumber.of(1),
            });
            const sh = ctx.obj({
              ShadingType: 3,
              ColorSpace: PDFName.of('DeviceRGB'),
              Coords: ctx.obj([100, 300, 0, 100, 300, 70]),
              Domain: ctx.obj([0, 1]),
              Extend: ctx.obj([true, true]),
              Function: ctx.register(fn),
            });
            const patStream = ctx.flateStream('0 0 0.8 RG 2 w 0 4 m 8 4 l S', {
              Type: 'Pattern',
              PatternType: 1,
              PaintType: 1,
              TilingType: 1,
              BBox: [0, 0, 8, 8],
              XStep: 8,
              YStep: 8,
              Resources: {},
            });
            const gsShadow = ctx.obj({ Type: 'ExtGState', ca: 0.6 });
            resources.set(PDFName.of('Shading'), ctx.obj({ R1: ctx.register(sh) }));
            resources.set(PDFName.of('Pattern'), ctx.obj({ P1: ctx.register(patStream) }));
            resources.set(PDFName.of('ExtGState'), ctx.obj({ GS1: ctx.register(gsShadow) }));
            return [
              'BT /F0 10 Tf 20 382 Td (Render check) Tj ET',
              // Radial gradient box: PDF (30,230)-(170,370) => top-down (30,30)-(170,170), center (100,100) red -> corner blue
              'q 30 230 140 140 re W n /R1 sh Q',
              // Orange backing + transparent blue horizontal stripe tiling: top-down (210,30)-(350,170)
              'q 1 0.53 0 rg 210 230 140 140 re f Q',
              'q /Pattern cs /P1 scn 210 230 140 140 re f Q',
              // Drop shadow box: foreground top-down (50,230)-(190,310), offset shadow (+10,+10) => shadow band at (60..195, 312..318)
              'q /GS1 gs 0 0 0 rg 60 80 140 80 re f Q',
              'q 0.98 0.98 0.98 rg 0.2 0.2 0.2 RG 1 w 50 90 140 80 re B Q',
            ].join('\n');
          },
        },
      ]);

      const pptx = await pdfToPptx(vectorPdf, {}, 'lo-vec');
      await validateXmlZip(pptx, 'lo-vec-pptx-xml-');
      const pptxPages = await renderOfficeViaLibreOffice(pptx, 'pptx', 'lo-vec-pptx-');
      expect(pptxPages).toHaveLength(1);
      // Radial center red, corner blue.
      const [prC, , pbC] = pptxPages[0].pixelAt(100, 100);
      const [prE, , pbE] = pptxPages[0].pixelAt(35, 35);
      expect(prC).toBeGreaterThan(200);
      expect(pbC).toBeLessThan(60);
      expect(pbE).toBeGreaterThan(180);
      expect(prE).toBeLessThan(80);
      // Tiling box has BOTH blue stripe pixels AND underlying orange pixels (proving bgClr is transparent!).
      let pptxBlue = 0;
      let pptxOrange = 0;
      for (let y = 40; y < 160; y += 2) {
        for (let x = 220; x < 340; x += 2) {
          const [r, g, b] = pptxPages[0].pixelAt(x, y);
          if (b > 130 && r < 100) pptxBlue++;
          if (r > 200 && g > 90 && b < 70) pptxOrange++;
        }
      }
      expect(pptxBlue).toBeGreaterThan(50);
      expect(pptxOrange).toBeGreaterThan(50);
      // Drop shadow darkens pixels just below the white card (y=314, x=120).
      const [psR, psG, psB] = pptxPages[0].pixelAt(120, 314);
      expect(Math.max(psR, psG, psB)).toBeLessThan(210);

      const { extracted: vecDocModel } = await readPdfDocument(vectorPdf, { images: false, colour: true, pages: true });
      const vecDocx = await documentToDocx(vecDocModel.model);
      await validateXmlZip(vecDocx, 'lo-vec-docx-xml-');
      const docxPages = await renderOfficeViaLibreOffice(vecDocx, 'docx', 'lo-vec-docx-');
      expect(docxPages).toHaveLength(1);
      const [drC, , dbC] = docxPages[0].pixelAt(100, 100);
      const [drE, , dbE] = docxPages[0].pixelAt(35, 35);
      expect(drC).toBeGreaterThan(200);
      expect(dbC).toBeLessThan(60);
      expect(dbE).toBeGreaterThan(180);
      expect(drE).toBeLessThan(80);
      let docxBlue = 0;
      let docxOrange = 0;
      for (let y = 40; y < 160; y += 2) {
        for (let x = 220; x < 340; x += 2) {
          const [r, g, b] = docxPages[0].pixelAt(x, y);
          if (b > 130 && r < 100) docxBlue++;
          if (r > 200 && g > 90 && b < 70) docxOrange++;
        }
      }
      expect(docxBlue).toBeGreaterThan(50);
      expect(docxOrange).toBeGreaterThan(50);
      const [dsR, dsG, dsB] = docxPages[0].pixelAt(120, 314);
      expect(Math.max(dsR, dsG, dsB)).toBeLessThan(210);

      // 2. Multi-page DOCX with cover page (navy bg, omitsHeader), white page 2 with red header bar, cyan page 3 with red header bar ON TOP of cyan bg.
      const multiBgPdf = await pdfWithPages([
        {
          width: 400,
          height: 500,
          build: () =>
            [
              'q 0.05 0.28 0.63 rg 0 0 400 500 re f Q',
              'q 1 1 1 rg BT /F0 14 Tf 50 380 Td (Navy cover page) Tj ET Q',
            ].join('\n'),
        },
        {
          width: 400,
          height: 500,
          build: () =>
            [
              'q 0.8 0.1 0.1 rg 20 468 360 16 re f Q',
              'q 1 1 1 rg BT /F0 10 Tf 30 472 Td (Running Header Bar) Tj ET Q',
              'q 0 0 0 rg BT /F0 12 Tf 50 360 Td (White body page two) Tj ET Q',
            ].join('\n'),
        },
        {
          width: 400,
          height: 500,
          build: () =>
            [
              'q 0.2 0.8 0.8 rg 0 0 400 500 re f Q',
              'q 0.8 0.1 0.1 rg 20 468 360 16 re f Q',
              'q 1 1 1 rg BT /F0 10 Tf 30 472 Td (Running Header Bar) Tj ET Q',
              'q 0 0 0 rg BT /F0 12 Tf 50 360 Td (Cyan body page three) Tj ET Q',
            ].join('\n'),
        },
      ]);
      const { extracted: multiModel } = await readPdfDocument(multiBgPdf, { images: false, colour: true, pages: true });
      const multiDocx = await documentToDocx(multiModel.model);
      await validateXmlZip(multiDocx, 'lo-multi-bg-xml-');
      const multiPages = await renderOfficeViaLibreOffice(multiDocx, 'docx', 'lo-multi-bg-');
      expect(multiPages).toHaveLength(3);
      // Page 1 margin (10, 250) is navy AND header bar (200, 24) is navy (header omitted on cover).
      const [p1R, p1G, p1B] = multiPages[0].pixelAt(10, 250);
      expect(p1R).toBeLessThan(40);
      expect(p1B).toBeGreaterThan(130);
      const [p1hR, , p1hB] = multiPages[0].pixelAt(200, 24);
      expect(p1hR).toBeLessThan(40);
      expect(p1hB).toBeGreaterThan(130);
      // Page 2 margin is white AND header bar (200, 24) is red.
      const [p2R, p2G, p2B] = multiPages[1].pixelAt(10, 250);
      expect(Math.min(p2R, p2G, p2B)).toBeGreaterThan(240);
      const [p2hR, p2hG, p2hB] = multiPages[1].pixelAt(200, 24);
      expect(p2hR).toBeGreaterThan(180);
      expect(p2hG).toBeLessThan(50);
      expect(p2hB).toBeLessThan(50);
      // Page 3 margin (10, 250) is cyan AND header bar (200, 24) is STILL red (drawn above the cyan background!).
      const [p3R, p3G, p3B] = multiPages[2].pixelAt(10, 250);
      expect(p3R).toBeLessThan(80);
      expect(p3G).toBeGreaterThan(180);
      expect(p3B).toBeGreaterThan(180);
      const [p3hR, p3hG, p3hB] = multiPages[2].pixelAt(200, 24);
      expect(p3hR).toBeGreaterThan(180);
      expect(p3hG).toBeLessThan(50);
      expect(p3hB).toBeLessThan(50);

      // 3. Uniform solid background (<w:background> + <w:displayBackgroundShape/>) renders in Writer page margins!
      const uniformPdf = await pdfWithPages([
        {
          width: 400,
          height: 500,
          build: () =>
            [
              'q 0.95 0.90 0.70 rg 0 0 400 500 re f Q',
              'q 0 0 0 rg BT /F0 12 Tf 50 400 Td (Uniform background render page one) Tj ET Q',
            ].join('\n'),
        },
        {
          width: 400,
          height: 500,
          build: () =>
            [
              'q 0.95 0.90 0.70 rg 0 0 400 500 re f Q',
              'q 0 0 0 rg BT /F0 12 Tf 50 400 Td (Uniform background render page two) Tj ET Q',
            ].join('\n'),
        },
      ]);
      const { extracted: uniModel } = await readPdfDocument(uniformPdf, { images: false, colour: true, pages: true });
      const uniDocx = await documentToDocx(uniModel.model);
      await validateXmlZip(uniDocx, 'lo-uni-bg-xml-');
      const uniPages = await renderOfficeViaLibreOffice(uniDocx, 'docx', 'lo-uni-bg-');
      expect(uniPages).toHaveLength(2);
      for (const page of uniPages) {
        const [uR, uG, uB] = page.pixelAt(10, 250);
        expect(uR).toBeGreaterThan(220);
        expect(uG).toBeGreaterThan(205);
        expect(uB).toBeLessThan(195);
      }
    },
    180_000
  );
});
