import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { convertWithNativeSvg } from '../src/worker/engines';
import { planNativeRoutes } from '../src/worker/native-route-plan';
import { getFormatByExtension } from '../src/lib/registry';
import { FileExtensionSpoofError, UnprocessableCadInputError } from '../src/lib/types';
import { getOracleToolPath } from './helpers/differential-oracle';
import { emfOracleRecords, wmfOracleRecords } from './helpers/metafile-oracle';
import { requireRealworldSample } from './helpers/realworld-sample';
import { sofficeConvert } from './helpers/soffice-convert';
import { skipWithoutTools } from './helpers/strict-skip';
import { compareImages } from './helpers/vrt-engine';

/**
 * Sketch (.sk) and sK1 (.sk1) drawings through the dispatcher to every target the registry offers (entry 523). The inputs are the small
 * drawings of tests/fixtures/sketch (written from the format's behaviour specification, and two third-party files with open licences) and
 * the real files of the real-world corpus (Qt documentation diagrams, a game map, test outputs of autotrace, three sK1 drawings).
 * The output of each target is read by a program that is not the converter: the PDF by Poppler, the PostScript by Ghostscript, the SVG by
 * librsvg, EMF and WMF by the office suite, which opens them with its own import filters.
 */

const FIXTURES = path.join(__dirname, 'fixtures', 'sketch');
const TIMEOUT_MS = 600_000;
const toolsMissing = skipWithoutTools('pdftoppm', 'gs', 'soffice');
const vectorPdfToolsMissing = skipWithoutTools('rsvg-convert', 'pdfinfo', 'pdftotext', 'pdftoppm');
const MIN_READ_BACK_SSIM = 0.8;
/** Lowest SSIM of an EMF or WMF as the office suite draws it against the PNG. */
const MIN_METAFILE_SSIM = 0.6;
const EMR_STRETCHDIBITS = 81;
const EMR_POLYGON16 = 86;
const EMR_POLYPOLYGON16 = 91;
const META_STRETCHDIB = 0x0f43;
const META_POLYGON = 0x0324;
const WMF_HEADER_BYTES = 40;
const COMPARE_WIDTH = 400;

function wmfRecordFunctions(buffer: Buffer): number[] {
  const fns: number[] = [];
  for (let offset = WMF_HEADER_BYTES; offset + 6 <= buffer.length; ) {
    const words = buffer.readUInt32LE(offset);
    const fn = buffer.readUInt16LE(offset + 4);
    fns.push(fn);
    if (fn === 0 || words < 3) break;
    offset += words * 2;
  }
  return fns;
}

const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));
const DRAWINGS: ReadonlyArray<{ name: string; extension: 'sk' | 'sk1'; width: number; height: number }> = [
  { name: 'shapes.sk', extension: 'sk', width: 200, height: 200 },
  { name: 'pages.sk1', extension: 'sk1', width: 210, height: 60 },
  { name: 'gradients.sk', extension: 'sk', width: 300, height: 100 },
  { name: 'third-party-superconv.sk1', extension: 'sk1', width: 300, height: 225 },
];

function withFile<T>(bytes: Buffer, extension: string, use: (file: string, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sketch-pairs-'));
  try {
    const file = path.join(dir, `out.${extension}`);
    fs.writeFileSync(file, bytes);
    return use(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function toolPath(tool: 'pdftoppm' | 'gs'): string {
  const found = getOracleToolPath(tool);
  if (!found) throw new Error(`${tool} is not available`);
  return found;
}

function pdfPage(pdf: Buffer): Buffer {
  return withFile(pdf, 'pdf', (file, dir) => {
    execFileSync(toolPath('pdftoppm'), ['-png', '-r', '72', '-singlefile', file, path.join(dir, 'page')], { stdio: 'ignore' });
    return fs.readFileSync(path.join(dir, 'page.png'));
  });
}

function postscriptPage(source: Buffer, extension: 'eps' | 'ps'): Buffer {
  return withFile(source, extension, (file, dir) => {
    const out = path.join(dir, 'page.png');
    execFileSync(toolPath('gs'), ['-q', '-dBATCH', '-dNOPAUSE', '-dSAFER', '-dEPSCrop', '-sDEVICE=png16m', '-r72', `-sOutputFile=${out}`, file], { stdio: 'ignore' });
    return fs.readFileSync(out);
  });
}

async function flat(image: Buffer): Promise<Buffer> {
  return sharp(image).flatten({ background: '#ffffff' }).png().toBuffer();
}

/** The SSIM of two pictures of one drawing, each cut to what it draws and set to one size on white (a renderer's page edge and anti-aliasing differ a little). */
async function ssimOf(a: Buffer, b: Buffer): Promise<number> {
  const cut = async (image: Buffer): Promise<Buffer> => {
    const white = await flat(image);
    const trimmed = await sharp(white).trim({ background: '#ffffff', threshold: 24 }).png().toBuffer().catch(() => white);
    return sharp(trimmed).resize(COMPARE_WIDTH, COMPARE_WIDTH, { fit: 'fill' }).png().toBuffer();
  };
  return (await compareImages(await cut(a), await cut(b), { includeDiffImage: false })).ssim;
}

async function expectInk(image: Buffer, label: string): Promise<void> {
  const { channels } = await sharp(await flat(image)).stats();
  expect(Math.max(...channels.map((channel) => channel.max - channel.min)), `${label} is one flat colour`).toBeGreaterThan(0);
}

function convert(bytes: Buffer, extension: string, target: string, name: string): ReturnType<typeof dispatchConversion> {
  return dispatchConversion(bytes, extension, target, {}, name);
}

describe('the PDF of a drawing is the vector page that librsvg writes of its SVG, as for an SVG file', () => {
  it.each(['sk', 'sk1'])('the worker plans its SVG route for a .%s source written as PDF and for no other target', (source) => {
    const plan = (src: string, tgt: string) => planNativeRoutes({ src, tgt, input: Buffer.alloc(0), options: {}, isNativeTextPdf: false }).svg;
    expect(plan(source, 'pdf')).toBe(true);
    expect(plan(source, 'png')).toBe(false);
  });

  it.skipIf(vectorPdfToolsMissing)('writes shapes.sk as a PDF page of the size of the drawing, with its text as text', async () => {
    const result = await convertWithNativeSvg(fixture('shapes.sk'), 'sk', 'pdf', { throwOnUnavailable: true }, 'shapes.sk');
    const pdf = result?.filePath ? fs.readFileSync(result.filePath) : result?.buffer;
    expect(pdf?.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const info = withFile(pdf as Buffer, 'pdf', (file) => execFileSync(getOracleToolPath('pdfinfo') as string, [file]).toString());
    expect(info).toMatch(/Page size:\s+200 x 200 pts/);
    const text = withFile(pdf as Buffer, 'pdf', (file) => execFileSync(getOracleToolPath('pdftotext') as string, [file, '-']).toString());
    expect(text).toContain('Hi');
    const png = (await convert(fixture('shapes.sk'), 'sk', 'png', 'shapes.sk')).buffer;
    expect(await ssimOf(pdfPage(pdf as Buffer), png)).toBeGreaterThan(MIN_READ_BACK_SSIM);
  }, TIMEOUT_MS);
});

describe('the registry offers the reference targets and the metafiles', () => {
  it.each(['sk', 'sk1'])('.%s is available and offers DXF, EPS, PDF, PNG, PS, SVG, EMF and WMF', (extension) => {
    const definition = getFormatByExtension(extension);
    expect(definition?.available).not.toBe(false);
    expect([...(definition?.targetFormats ?? [])].sort()).toEqual(['dxf', 'emf', 'eps', 'pdf', 'png', 'ps', 'svg', 'wmf']);
  });
});

describe('every target of the drawings of tests/fixtures/sketch', () => {
  it.each(DRAWINGS)('$name is written as every target the registry offers', async ({ name, extension, width, height }) => {
    const bytes = fixture(name);
    for (const target of getFormatByExtension(extension)?.targetFormats ?? []) {
      const result = await convert(bytes, extension, target, name);
      const out = result.buffer;
      expect(out.length, `${name} -> ${target}`).toBeGreaterThan(0);
      if (target === 'svg') {
        const svg = out.toString('utf8');
        expect(svg).toMatch(new RegExp(`<svg[^>]*width="${width}" height="${height}"`));
      } else if (target === 'png') {
        const meta = await sharp(out).metadata();
        expect(meta.width! / meta.height!, `${name} png aspect`).toBeCloseTo(width / height, 2);
        await expectInk(out, `${name} -> png`);
      } else if (target === 'pdf') {
        expect(out.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      } else if (target === 'eps' || target === 'ps') {
        expect(out.subarray(0, 2).toString('latin1')).toBe('%!');
      } else if (target === 'dxf') {
        const lines = out.toString('utf8').trimEnd().split(/\r?\n/);
        expect(lines.slice(0, 2).map((line) => line.trim())).toEqual(['0', 'SECTION']);
        expect(lines.slice(-2).map((line) => line.trim())).toEqual(['0', 'EOF']);
      } else if (target === 'emf') {
        expect(out.readUInt32LE(0)).toBe(1);
        expect(out.subarray(40, 44).toString('latin1')).toBe(' EMF');
      } else if (target === 'wmf') {
        expect(out.readUInt32LE(0)).toBe(0x9ac6cdd7);
      }
    }
  }, TIMEOUT_MS);

  it('draws the shapes where the file puts them: the pixels of the PNG at points worked out from the records', async () => {
    const png = (await convert(fixture('shapes.sk'), 'sk', 'png', 'shapes.sk')).buffer;
    const scale = 300 / 72;
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number): number[] => {
      const index = (Math.round(y * scale) * info.width + Math.round(x * scale)) * 4;
      return [...data.subarray(index, index + 4)];
    };
    // The page is 200 points square with the origin at the lower left; the file's y runs up.
    expect(at(30, 25)).toEqual([255, 0, 0, 255]);
    expect(at(80, 25).slice(0, 3)).toEqual([0, 153, 0]);
    expect(at(125, 25)).toEqual([0, 0, 255, 255]);
    expect(at(15, 80)).toEqual([255, 255, 0, 255]);
    expect(at(30, 80)[3]).toBe(0);
    expect(at(100, 120)[3]).toBe(0);
  }, TIMEOUT_MS);

  it('writes a drawing in a gzip wrapper as the plain file', async () => {
    const plain = (await convert(fixture('shapes.sk'), 'sk', 'svg', 'shapes.sk')).buffer;
    const zipped = (await convert(zlib.gzipSync(fixture('shapes.sk')), 'sk', 'svg', 'shapes.sk.gz')).buffer;
    expect(zipped.equals(plain)).toBe(true);
  });

  it('refuses a file with the header of a drawing and no drawing with a 422, and a file that is no drawing at the signature check', async () => {
    const empty = await convert(fixture('third-party-magic-only.sk1'), 'sk1', 'png', 'magic-only.sk1').catch((error: unknown) => error);
    expect(empty).toBeInstanceOf(UnprocessableCadInputError);
    expect((empty as UnprocessableCadInputError).status).toBe(422);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const spoof = await convert(svg, 'sk', 'png', 'drawing.sk').catch((error: unknown) => error);
    expect(spoof).toBeInstanceOf(FileExtensionSpoofError);
  });
});

describe.skipIf(toolsMissing)('the output read back by other programs', () => {
  it.each(DRAWINGS)('$name: the PDF, the PostScript and the EPS look like the PNG', async ({ name, extension }) => {
    const bytes = fixture(name);
    const png = (await convert(bytes, extension, 'png', name)).buffer;
    const pdf = (await convert(bytes, extension, 'pdf', name)).buffer;
    const eps = (await convert(bytes, extension, 'eps', name)).buffer;
    const ps = (await convert(bytes, extension, 'ps', name)).buffer;
    expect(await ssimOf(pdfPage(pdf), png), `${name} pdf`).toBeGreaterThan(MIN_READ_BACK_SSIM);
    expect(await ssimOf(postscriptPage(eps, 'eps'), png), `${name} eps`).toBeGreaterThan(MIN_READ_BACK_SSIM);
    expect(await ssimOf(postscriptPage(ps, 'ps'), png), `${name} ps`).toBeGreaterThan(MIN_READ_BACK_SSIM);
  }, TIMEOUT_MS);

  it.each(DRAWINGS)('$name: the office suite opens the EMF and the WMF and draws the same picture', async ({ name, extension }) => {
    const bytes = fixture(name);
    const png = (await convert(bytes, extension, 'png', name)).buffer;
    for (const target of ['emf', 'wmf']) {
      const written = (await convert(bytes, extension, target, name)).buffer;
      const drawn = sofficeConvert(written, `drawing.${target}`, 'png', (output) => output.read());
      await expectInk(drawn, `${name} -> ${target}`);
      const score = await ssimOf(drawn, png);
      expect(score, `${name} -> ${target} drawn by the office suite`).toBeGreaterThan(MIN_METAFILE_SSIM);
      if (name === 'gradients.sk') expect(score, `${name} -> ${target} smooth cone bitmap`).toBeGreaterThan(0.93);
    }
  }, TIMEOUT_MS);
});

describe('conical gradients and embedded pictures in EMF and WMF', () => {
  it('writes the conical square of gradients.sk as one bitmap record while keeping linear and radial squares vector', async () => {
    const bytes = fixture('gradients.sk');
    const emf = (await convert(bytes, 'sk', 'emf', 'gradients.sk')).buffer;
    const wmf = (await convert(bytes, 'sk', 'wmf', 'gradients.sk')).buffer;
    const emfTypes = emfOracleRecords(emf).records.map((record) => record.type);
    const wmfFns = wmfRecordFunctions(wmf);
    expect(wmfOracleRecords(wmf).hasEof).toBe(true);
    expect(emfTypes.filter((type) => type === EMR_STRETCHDIBITS)).toHaveLength(1);
    expect(emfTypes.filter((type) => type === EMR_POLYGON16).length).toBeGreaterThan(100);
    expect(emfTypes.filter((type) => type === EMR_POLYGON16).length).toBeLessThan(250);
    expect(wmfFns.filter((fn) => fn === META_STRETCHDIB)).toHaveLength(1);
    expect(wmfFns.filter((fn) => fn === META_POLYGON).length).toBeGreaterThan(100);
    expect(wmfFns.filter((fn) => fn === META_POLYGON).length).toBeLessThan(250);
  }, TIMEOUT_MS);

  it('converts a drawing with both an embedded bitmap and text to EMF and WMF without full-page rasterization', async () => {
    const png = await sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
    const sk = Buffer.from(
      `##Sketch 1 2\ndocument()\nlayout((200,100),0)\nlayer('L',1,1,0,0,(0,0,0))\nbm(1)\n${png.toString('base64')}\n-\nim((20,0,0,20,10,10),1)\nfp((0,0,0))\nle()\nFn('Helvetica-Bold')\ntxt('Label',(100,40))\n`,
      'latin1'
    );
    const emf = (await convert(sk, 'sk', 'emf', 'embed-text.sk')).buffer;
    const wmf = (await convert(sk, 'sk', 'wmf', 'embed-text.sk')).buffer;
    const emfTypes = emfOracleRecords(emf).records.map((record) => record.type);
    const wmfFns = wmfRecordFunctions(wmf);
    expect(wmfOracleRecords(wmf).hasEof).toBe(true);
    expect(emfTypes.filter((type) => type === EMR_STRETCHDIBITS)).toHaveLength(1);
    expect(emfTypes.filter((type) => type === EMR_POLYGON16 || type === EMR_POLYPOLYGON16).length).toBeGreaterThan(0);
    expect(wmfFns.filter((fn) => fn === META_STRETCHDIB)).toHaveLength(1);
    expect(emf.length).toBeLessThan(100_000);
    expect(wmf.length).toBeLessThan(100_000);
  }, TIMEOUT_MS);

  it('keeps masked conical gradients and rotated embedded bitmaps with text compact and visually accurate in EMF and WMF', async () => {
    const png = await sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
    const maskedSk = Buffer.from(
      `##Sketch 1 2\ndocument()\nlayout((200,200),0)\nlayer('L',1,1,0,0,(0,0,0))\nM()\ne(15,0,0,15,30,30)\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(180,0,0,180,10,10)\nM_()\nfp((0,0.6,0))\nle()\nr(40,0,0,40,120,120)\nfp((0,0,0))\nle()\ntxt('Mask',(120,40))\n`,
      'latin1'
    );
    const maskedEmf = (await convert(maskedSk, 'sk', 'emf', 'masked-cone.sk')).buffer;
    const maskedWmf = (await convert(maskedSk, 'sk', 'wmf', 'masked-cone.sk')).buffer;
    expect(emfOracleRecords(maskedEmf).records.filter((record) => record.type === EMR_STRETCHDIBITS)).toHaveLength(1);
    expect(wmfRecordFunctions(maskedWmf).filter((fn) => fn === META_STRETCHDIB)).toHaveLength(1);
    // Clipped to the 30x30 pt mask instead of the unclipped 180x180 pt rectangle (>400 KB).
    expect(maskedEmf.length).toBeLessThan(40_000);
    expect(maskedWmf.length).toBeLessThan(40_000);

    const rotatedSk = Buffer.from(
      `##Sketch 1 2\ndocument()\nlayout((200,200),0)\nlayer('L',1,1,0,0,(0,0,0))\nbm(1)\n${png.toString('base64')}\n-\nim((14,14,-14,14,80,80),1)\nfp((0,0,0))\nle()\ntxt('Rot',(10,180))\n`,
      'latin1'
    );
    const rotatedEmf = (await convert(rotatedSk, 'sk', 'emf', 'rotated-embed.sk')).buffer;
    const rotatedWmf = (await convert(rotatedSk, 'sk', 'wmf', 'rotated-embed.sk')).buffer;
    expect(emfOracleRecords(rotatedEmf).records.filter((record) => record.type === EMR_STRETCHDIBITS)).toHaveLength(1);
    expect(wmfRecordFunctions(rotatedWmf).filter((fn) => fn === META_STRETCHDIB)).toHaveLength(1);
    expect(rotatedEmf.length).toBeLessThan(100_000);
    expect(rotatedWmf.length).toBeLessThan(100_000);
    if (!toolsMissing) {
      const maskedPng = (await convert(maskedSk, 'sk', 'png', 'masked-cone.sk')).buffer;
      const maskedEmfDrawn = sofficeConvert(maskedEmf, 'masked-cone.emf', 'png', (output) => output.read());
      expect(await ssimOf(maskedEmfDrawn, maskedPng)).toBeGreaterThan(0.85);
      const rotatedPng = (await convert(rotatedSk, 'sk', 'png', 'rotated-embed.sk')).buffer;
      const rotatedEmfDrawn = sofficeConvert(rotatedEmf, 'rotated-embed.emf', 'png', (output) => output.read());
      expect(await ssimOf(rotatedEmfDrawn, rotatedPng)).toBeGreaterThan(0.85);
    }
  }, TIMEOUT_MS);
});

/** The real files of the corpus, each the text of a drawing a program other than the converter wrote. */
const REAL_SAMPLES: ReadonlyArray<{ id: string; extension: 'sk' | 'sk1' }> = [
  { id: 'qt-qcolor-saturation.sk', extension: 'sk' },
  { id: 'qt-car.sk', extension: 'sk' },
  { id: 'qt-house.sk', extension: 'sk' },
  { id: 'qt-embedded-architecture.sk', extension: 'sk' },
  { id: 'qt-coordinatesystem-transformations.sk', extension: 'sk' },
  { id: 'warmux-arbre.sk', extension: 'sk' },
  { id: 'autotrace-testrect.sk', extension: 'sk' },
  { id: 'autotrace-a.sk', extension: 'sk' },
  { id: 'onelife-drawinggrid.sk', extension: 'sk' },
  { id: 'r74n-favicon.sk1', extension: 'sk1' },
  { id: 'mmmv-notes-logo.sk1', extension: 'sk1' },
  { id: 'superconverter-sample.sk1', extension: 'sk1' },
];

describe('real drawings of the corpus', () => {
  for (const { id, extension } of REAL_SAMPLES) {
    it(`${id} is written as every target the registry offers`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, id);
      for (const target of getFormatByExtension(extension)?.targetFormats ?? []) {
        const result = await convert(bytes, extension, target, id);
        expect(result.buffer.length, `${id} -> ${target}`).toBeGreaterThan(0);
        if (target === 'png') await expectInk(result.buffer, `${id} -> png`);
        if (target === 'svg') expect(result.buffer.toString('utf8'), `${id} -> svg`).toMatch(/^<svg [^>]*viewBox="0 0 [\d.]+ [\d.]+"><(?:defs|g)/);
      }
    }, TIMEOUT_MS);
  }

  it('draws the texts of the Qt diagrams, and the saturation bar from white at 0 to blue at 255', async (ctx) => {
    const architecture = (await requireRealworldSample(ctx, 'qt-embedded-architecture.sk')).bytes;
    const svg = (await convert(architecture, 'sk', 'svg', 'architecture.sk')).buffer.toString('utf8');
    const texts = [...architecture.toString('latin1').matchAll(/^txt\('([^']*)'/gm)].map((match) => match[1]);
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(svg, text).toContain(`>${text}</tspan>`);
    const saturation = (await requireRealworldSample(ctx, 'qt-qcolor-saturation.sk')).bytes;
    const { data, info } = await sharp((await convert(saturation, 'sk', 'png', 'saturation.sk')).buffer).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
    const scale = info.width / 595.28;
    // The bar spans 65 to 212 points from the left and 48 to 67 points from the top of the page; stop 0 (white) is at the left end.
    const pixel = (x: number, y: number): number[] => {
      const at = (Math.round(y * scale) * info.width + Math.round(x * scale)) * 3;
      return [...data.subarray(at, at + 3)];
    };
    const left = pixel(68, 58);
    const right = pixel(208, 58);
    expect(left[0]).toBeGreaterThan(230);
    expect(right[0]).toBeLessThan(40);
    expect(right[2]).toBeGreaterThan(230);
  }, TIMEOUT_MS);

  it('clips each mask group of the game map to its mask, and closes every path of the autotrace glyph', async (ctx) => {
    const map = (await requireRealworldSample(ctx, 'warmux-arbre.sk')).bytes;
    const masks = map.toString('latin1').split(/\r?\n/).filter((line) => line === 'M()').length;
    const svg = (await convert(map, 'sk', 'svg', 'arbre.sk')).buffer.toString('utf8');
    expect(masks).toBeGreaterThan(0);
    expect(svg.match(/<clipPath id="m\d+"/g)).toHaveLength(masks);
    const glyph = (await requireRealworldSample(ctx, 'autotrace-a.sk')).bytes;
    const closed = glyph.toString('latin1').split(/\r?\n/).filter((line) => line === 'bC()').length;
    const glyphSvg = (await convert(glyph, 'sk', 'svg', 'a.sk')).buffer.toString('utf8');
    expect(glyphSvg.match(/<path /g)).toHaveLength(closed);
    expect(glyphSvg.match(/Z"/g)).toHaveLength(closed);
  }, TIMEOUT_MS);

  it('draws the three conical circles of qt-coordinatesystem-transformations.sk matching Qt published output and embeds compact EMF/WMF bitmaps', async (ctx) => {
    const bytes = (await requireRealworldSample(ctx, 'qt-coordinatesystem-transformations.sk')).bytes;
    const png = (await convert(bytes, 'sk', 'png', 'coordinatesystem-transformations.sk')).buffer;
    const { data, info } = await sharp(png).flatten({ background: '#ffffff' }).raw().toBuffer({ resolveWithObject: true });
    const scale = info.width / 595.28;
    const pixel = (sx: number, sy: number): number[] => {
      const at = (Math.round((841.89 - sy) * scale) * info.width + Math.round(sx * scale)) * 3;
      return [...data.subarray(at, at + 3)];
    };
    // Middle circle e(24,0,0,-24,313.638,665.945) with pgc(0.5,0.5,1,0): stop 0 olive gold on right (+dx), stop 1 near-white on left (-dx), symmetric top/bottom.
    const right = pixel(313.638 + 15, 665.945);
    const left = pixel(313.638 - 15, 665.945);
    const top = pixel(313.638, 665.945 + 15);
    const bottom = pixel(313.638, 665.945 - 15);
    expect(right[0]).toBeGreaterThan(165);
    expect(right[0]).toBeLessThan(195);
    expect(right[2]).toBeLessThan(90);
    expect(left[0]).toBeGreaterThan(240);
    expect(left[2]).toBeGreaterThan(240);
    expect(Math.abs(top[0] - bottom[0])).toBeLessThanOrEqual(4);
    expect(Math.abs(top[2] - bottom[2])).toBeLessThanOrEqual(4);

    // EMF and WMF keep vector arrows and outlined text while embedding 3 compact bitmaps for the 3 conical circles + dashed boxes.
    const emf = (await convert(bytes, 'sk', 'emf', 'coordinatesystem-transformations.sk')).buffer;
    const wmf = (await convert(bytes, 'sk', 'wmf', 'coordinatesystem-transformations.sk')).buffer;
    expect(emfOracleRecords(emf).records.filter((record) => record.type === EMR_STRETCHDIBITS)).toHaveLength(3);
    expect(emfOracleRecords(emf).records.filter((record) => record.type === EMR_POLYPOLYGON16).length).toBeGreaterThan(0);
    expect(wmfOracleRecords(wmf).hasEof).toBe(true);
    expect(wmfRecordFunctions(wmf).filter((fn) => fn === META_STRETCHDIB)).toHaveLength(3);
    expect(emf.length).toBeLessThan(500_000);
    expect(wmf.length).toBeLessThan(500_000);
    if (!toolsMissing) {
      const emfDrawn = sofficeConvert(emf, 'qt-coord.emf', 'png', (output) => output.read());
      const wmfDrawn = sofficeConvert(wmf, 'qt-coord.wmf', 'png', (output) => output.read());
      expect(await ssimOf(emfDrawn, png)).toBeGreaterThan(0.85);
      expect(await ssimOf(wmfDrawn, png)).toBeGreaterThan(0.85);
    }
  }, TIMEOUT_MS);
});
