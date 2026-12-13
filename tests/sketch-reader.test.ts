import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { parseSkRecord, SkSyntaxError } from '../src/lib/conversions/sketch/sketch-lexer';
import { readSketch, sketchToMetafileSvgs, sketchToSvg } from '../src/lib/conversions/sketch';
import { conicalBitmapSize, PictureBudget, rasterizeConicalGradient } from '../src/lib/conversions/sketch/sketch-image';
import type { SkDrawing, SkNode, SkShapeNode } from '../src/lib/conversions/sketch/sketch-model';
import {
  MAX_SKETCH_BYTES,
  MAX_SKETCH_CONICAL_SIDE,
  MAX_SKETCH_DEPTH,
  MAX_SKETCH_NODES,
  MAX_SKETCH_PAGES,
} from '../src/lib/conversions/sketch/sketch-limits';
import { DecompressionLimitError, PayloadLimitError, UnprocessableCadInputError } from '../src/lib/types';

/**
 * The reader of Sketch (.sk) and sK1 (.sk1) drawings. The expectations are the rules of the format as written in the behaviour
 * specification (a record's meaning, the y-up points, the pending style that the next object takes, the gradient ends), worked
 * out by hand into numbers, and the pictures a renderer other than the reader (libvips) draws from the SVG.
 */

const HEAD = '##Sketch 1 2\ndocument()\nlayout((200,100),0)\nlayer(\'L\',1,1,0,0,(0,0,0))\n';

function read(body: string, head = HEAD): SkDrawing {
  return readSketch(Buffer.from(head + body, 'latin1'));
}

function shapesOf(drawing: SkDrawing): SkShapeNode[] {
  const out: SkShapeNode[] = [];
  const walk = (nodes: readonly SkNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'shape') out.push(node);
      else if (node.kind === 'group') walk(node.children);
    }
  };
  for (const page of drawing.pages) for (const layer of page.layers) walk(layer.children);
  return out;
}

async function svgOf(body: string, head = HEAD, geometryOnly = false): Promise<string> {
  return sketchToSvg(Buffer.from(head + body, 'latin1'), { geometryOnly });
}

async function pixels(svg: string): Promise<{ at: (x: number, y: number) => number[]; width: number; height: number }> {
  const { data, info } = await sharp(Buffer.from(svg), { density: 72 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { at: (x, y) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)], width: info.width, height: info.height };
}

/** Whether a pixel is within 20 levels of a colour in each channel: libvips resamples a picture, so its colours are not exact. */
function near(pixel: number[], colour: number[]): boolean {
  return colour.every((level, i) => Math.abs(pixel[i] - level) <= 20);
}

describe('the record grammar reads literals and nothing else', () => {
  it('reads numbers, strings with their escapes, tuples, lists, trailing commas and keyword arguments', () => {
    expect(parseSkRecord("e(1,-2.5,1e2,+3.,0,.5)")).toEqual({ name: 'e', args: [1, -2.5, 100, 3, 0, 0.5] });
    expect(parseSkRecord(String.raw`Fn('a\x41\101\n\\\'b"c')`)).toEqual({ name: 'Fn', args: ['aAA\n\\\'b"c'] });
    expect(parseSkRecord('gl([(0,(1,0,0)),(1,(0,0,1)),])')).toEqual({ name: 'gl', args: [[[0, [1, 0, 0]], [1, [0, 0, 1]]]] });
    expect(parseSkRecord('ld((5,))')).toEqual({ name: 'ld', args: [[5]] });
    expect(parseSkRecord('PC("x", size=3, 7)')).toEqual({ name: 'PC', args: ['x', 7] });
    expect(parseSkRecord('bs 10,20,0')).toEqual({ name: 'bs', args: [10, 20, 0] });
    expect(parseSkRecord('  lw(2) # a comment')).toEqual({ name: 'lw', args: [2] });
    expect(parseSkRecord('# only a comment')).toBeNull();
    expect(parseSkRecord('   ')).toBeNull();
  });

  it.each([
    '__import__("os").system("true")',
    'lw(1+2)',
    'fp(rgb)',
    'fp(RGB(1,0,0))',
    'lw(0x10)',
    'lw(inf)',
    'lw(1e999)',
    'lw(nan)',
    'txt("unterminated)',
    'r(1,2,3',
    'r(1,2,3))',
    'lw(1) lw(2)',
    'lw(1).real',
    'lw(lambda: 1)',
    'fp([x for x in (1,2)])',
    String.raw`Fn('\xZZ')`,
    'a'.repeat(101) + '(1)',
    `lw(${'('.repeat(20)}1${')'.repeat(20)})`,
  ])('rejects %s as a syntax error without evaluating it', (line) => {
    expect(() => parseSkRecord(line)).toThrow(SkSyntaxError);
  });
});

describe('the pending style belongs to the next object only', () => {
  it('takes the style records for one object and starts the next from the defaults', () => {
    const shapes = shapesOf(read('fp((1,0,0))\nlw(3)\nr(10,0,0,10,0,0)\nr(10,0,0,10,20,0)\n'));
    expect(shapes[0].style).toMatchObject({ fill: { kind: 'solid', colour: { r: 1, g: 0, b: 0 } }, lineWidth: 3 });
    expect(shapes[1].style).toEqual({});
  });

  it('keeps the gradient and pattern registers across objects and copies the pattern at fp() and lp()', () => {
    const shapes = shapesOf(read('gl([(0,(1,0,0)),(1,(0,0,1))])\npgl(0,-1,0)\nfp()\nlp()\nr(10,0,0,10,0,0)\nfp()\nr(10,0,0,10,20,0)\n'));
    expect(shapes[0].style.fill).toMatchObject({ kind: 'linear', dx: 0, dy: -1, border: 0 });
    expect(shapes[0].style.line).toMatchObject({ kind: 'linear' });
    expect(shapes[1].style.fill).toMatchObject({ kind: 'linear' });
    expect(shapes[1].style.line).toBeUndefined();
  });

  it('merges a named style, the style records after it winning', () => {
    const shapes = shapesOf(read("fp((1,0,0))\nlw(4)\ndstyle('red')\nlw(1)\nstyle('red')\nlw(2)\nr(10,0,0,10,0,0)\nstyle('missing')\nr(1,0,0,1,0,0)\n"));
    expect(shapes[0].style).toMatchObject({ fill: { kind: 'solid' }, lineWidth: 2 });
    expect(shapes).toHaveLength(2);
  });
});

describe('paths', () => {
  it('starts a sub-path that begins with a curve at its end point and drops a repeated last node before the close', () => {
    const [shape] = shapesOf(read('b()\nbc(1,1,2,2,10,10,0)\nbs(20,10,0)\nbs(20,20,0)\nbs(10,10,0)\nbs(10,10,0)\nbC()\n'));
    expect(shape.subpaths).toHaveLength(1);
    expect(shape.subpaths[0]).toEqual({ ops: [0, 1, 1, 1], pts: [10, 10, 20, 10, 20, 20, 10, 10], closed: true });
  });

  it('keeps several sub-paths of one object, drops a lone node and an empty close, and reads the space form', () => {
    const [shape] = shapesOf(read('b()\nbs 0,0,0\nbs 10,0,0\nbn()\nbs(5,5,0)\nbn()\nbs(1,1,0)\nbs(2,2,0)\nbC()\nbn()\nbC()\n'));
    expect(shape.subpaths.map((path) => [path.closed, path.pts])).toEqual([
      [false, [0, 0, 10, 0]],
      [true, [1, 1, 2, 2]],
    ]);
  });

  it('drops the whole object when one of its lines is not a record', () => {
    expect(shapesOf(read('b()\nbs(0,0,0)\nbs(1,)x\nbs(5,5,0)\nr(1,0,0,1,0,0)\n'))).toHaveLength(1);
    expect(shapesOf(read('b(\nbs(0,0,0)\nbs(5,5,0)\nr(1,0,0,1,0,0)\n'))).toHaveLength(1);
  });

  it('reads a rectangle as the parallelogram its matrix makes of the unit square, with a negative height', () => {
    const [shape] = shapesOf(read('r(90,0,0,-65,35,810)\n'));
    expect(shape.subpaths[0].pts).toEqual([35, 810, 125, 810, 125, 745, 35, 745]);
  });

  it('rounds the corners of a rectangle by fractions of the edge lengths with four quarter ellipses', () => {
    const [shape] = shapesOf(read('r(100,0,0,50,0,0,0.2,0.4)\n'));
    const path = shape.subpaths[0];
    expect(path.ops.filter((op) => op === 2)).toHaveLength(4);
    const xs = path.pts.filter((_, i) => i % 2 === 0);
    const ys = path.pts.filter((_, i) => i % 2 === 1);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, 100, 0, 50]);
    // The straight sides start where the arcs end: 20 along the bottom edge, 20 up the left edge.
    expect(path.pts.slice(0, 2).map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 20]);
  });

  it('draws no rectangle or ellipse from a matrix of zeros', () => {
    expect(shapesOf(read('r(0,0,0,0,5,5)\ne(0,0,0,0,5,5)\n'))).toHaveLength(0);
  });

  it.each([
    ['e(10,0,0,10,50,50)', true, 4],
    ['e(10,0,0,10,50,50,1,1,2)', true, 4],
    ['e(10,0,0,10,50,50,0,1.5707963267948966,0)', false, 1],
    ['e(10,0,0,10,50,50,0,1.5707963267948966,1)', true, 1],
  ])('draws %s as a path whose closed state is %s with %i curves', (record, closed, curves) => {
    const [shape] = shapesOf(read(`${record}\n`));
    expect(shape.subpaths[0].closed).toBe(closed);
    expect(shape.subpaths[0].ops.filter((op) => op === 2)).toHaveLength(curves);
  });

  it('closes a pie slice through the centre and runs an arc whose start is above its end through 2 pi', () => {
    const [pie] = shapesOf(read('e(10,0,0,10,50,50,0,1.5707963267948966,2)\n'));
    expect(pie.subpaths[0].pts.slice(-2)).toEqual([50, 50]);
    const [wrap] = shapesOf(read('e(10,0,0,10,50,50,4.71238898038469,1.5707963267948966,0)\n'));
    // From 270 degrees counter-clockwise through 0 to 90: it begins at the bottom (y 40 in the file's up-axis) and ends at the top.
    expect(wrap.subpaths[0].pts.slice(0, 2).map(Math.round)).toEqual([50, 40]);
    expect(wrap.subpaths[0].pts.slice(-2).map(Math.round)).toEqual([50, 60]);
  });

  it('mirrors an arc with the matrix: the angles are in the unit circle before the matrix', () => {
    const [shape] = shapesOf(read('e(10,0,0,-10,50,50,0,1.5707963267948966,0)\n'));
    expect(shape.subpaths[0].pts.slice(-2).map(Math.round)).toEqual([50, 40]);
  });
});

describe('groups, layers and pages', () => {
  it('nests groups and masks, drops empty ones, and closes composites a file leaves open', () => {
    const drawing = read('G()\nG()\nG_()\nr(1,0,0,1,0,0)\nM()\nr(5,0,0,5,0,0)\nr(1,0,0,1,0,0)\nM_()\nG_()\nM()\nr(5,0,0,5,0,0)\nM_()\nG()\nr(2,0,0,2,0,0)\n');
    const top = drawing.pages[0].layers[0].children;
    expect(top.map((node) => node.kind)).toEqual(['group', 'group']);
    const [outer, unclosed] = top;
    expect(outer.kind === 'group' && outer.children.map((child) => (child.kind === 'group' ? (child.masked ? 'mask' : 'group') : child.kind))).toEqual(['shape', 'mask']);
    expect(unclosed.kind === 'group' && unclosed.children).toHaveLength(1);
  });

  it('ignores a closing record with nothing open', () => {
    expect(shapesOf(read('G_()\nM_()\nr(1,0,0,1,0,0)\n'))).toHaveLength(1);
  });

  it('keeps the layer flags, leaves the guide and grid layers out, and puts the master layer apart from the pages', () => {
    const drawing = read("r(1,0,0,1,0,0)\nlayer('Hidden',0,0,0,0,(0,0,0))\nr(2,0,0,2,0,0)\nguidelayer('G',1,0,0,1,(0,0,1))\nguide(10,1)\nr(3,0,0,3,0,0)\ngrid((0,0,5,5),1,(0,0,1),'Grid')\nr(4,0,0,4,0,0)\nmasterlayer('M',1,1,0,0,(0,0,0))\nr(5,0,0,5,0,0)\n", '##sK1 1 2\ndocument()\nlayout(\'\',(10,10),0)\npage()\nlayer(\'A\',1,1,0,0,("RGB",0,0,0))\n');
    expect(drawing.pages[0].layers.map((layer) => [layer.name, layer.visible, layer.printable, layer.children.length])).toEqual([
      ['A', true, true, 1],
      ['Hidden', false, false, 1],
    ]);
    expect(drawing.masterLayers.map((layer) => layer.children.length)).toEqual([1]);
  });

  it('reads the page size from a name, a tuple and the orientation, and an unknown name as A4', () => {
    const size = (layout: string) => read('r(1,0,0,1,0,0)\n', `##Sketch 1 2\ndocument()\n${layout}\n`).pages[0];
    expect(size("layout('A4',0)")).toMatchObject({ width: 595.28, height: 841.89 });
    expect(size("layout('A4',1)")).toMatchObject({ width: 841.89, height: 595.28 });
    expect(size("layout('letter',0)")).toMatchObject({ width: 612, height: 792 });
    expect(size('layout((300,225),0)')).toMatchObject({ width: 300, height: 225 });
    expect(size("layout('nonsense',0)")).toMatchObject({ width: 595.28, height: 841.89 });
  });

  it('gives each sK1 page its own size and the layout size to a page without arguments', () => {
    const drawing = readSketch(Buffer.from("##sK1 1 2\ndocument()\nlayout('',(100,50),0)\npage()\nlayer('a',1,1,0,0,(0,0,0))\nr(1,0,0,1,0,0)\npage('Two','',(80,60),0)\nlayer('b',1,1,0,0,(0,0,0))\nr(1,0,0,1,0,0)\n"));
    expect(drawing.pages.map((page) => [page.width, page.height, page.layers.length])).toEqual([[100, 50, 1], [80, 60, 1]]);
  });
});

describe('colours and text', () => {
  it('reads RGB with and without opacity, CMYK, SPOT through its RGB values, and the list form some converters write', () => {
    const [a, b, c, d, e, f] = shapesOf(
      read('fp(("RGB",1,0.5,0))\nr(1,0,0,1,0,0)\nfp(("RGB",0,0,1,0.25))\nr(1,0,0,1,0,0)\nfp(("CMYK",0,0,0,0))\nr(1,0,0,1,0,0)\nfp(("SPOT","p","n",0.1,0.2,0.3,0,0,0,1))\nr(1,0,0,1,0,0)\nfp(["RGB",[0,1,0],0.5,""])\nr(1,0,0,1,0,0)\nfp(("bogus",1))\nr(1,0,0,1,0,0)\n')
    );
    const solid = (shape: SkShapeNode) => (shape.style.fill?.kind === 'solid' ? shape.style.fill.colour : null);
    expect(solid(a)).toEqual({ r: 1, g: 0.5, b: 0, a: 1 });
    expect(solid(b)).toEqual({ r: 0, g: 0, b: 1, a: 0.25 });
    expect(solid(c)).toEqual({ r: 1, g: 1, b: 1, a: 1 });
    expect(solid(d)).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 });
    expect(solid(e)).toEqual({ r: 0, g: 1, b: 0, a: 0.5 });
    expect(solid(f)).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });

  it('reads sK1 text as the lines that follow the record, UTF-8, and a legacy text with its \\u escapes', () => {
    const drawing = readSketch(
      Buffer.from("##sK1 1 2\ndocument()\nlayout('',(100,50),0)\npage()\nlayer('a',1,1,0,0,(0,0,0))\nfp((0,0,0))\ntxt(2,(5,40),1,0,1,1,1.5)\nHello\nWörld\ntxt('A\\u0042',(1,0,0,1,0,0))\ntxt(0,(1,1))\nr(1,0,0,1,0,0)\n", 'utf8')
    );
    const texts = drawing.pages[0].layers[0].children.filter((node) => node.kind === 'text');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatchObject({ lines: ['Hello', 'Wörld'], halign: 1, lineGap: 1.5, trafo: [1, 0, 0, 1, 5, 40] });
    expect(texts[1]).toMatchObject({ lines: ['AB'] });
  });

  it('reads the text of a Sketch file as UTF-8 and, where the bytes are not UTF-8, as Latin-1', () => {
    const drawing = readSketch(Buffer.concat([Buffer.from(HEAD + "fp((0,0,0))\ntxt('", 'latin1'), Buffer.from([0xc3, 0xa9, 0x5c, 0x78, 0x65, 0x39]), Buffer.from("',(1,2))\n", 'latin1')]));
    const [text] = drawing.pages[0].layers[0].children;
    expect(text).toMatchObject({ kind: 'text', lines: ['éé'.replace('éé', 'Ã©é')] });
  });
});

describe('the SVG of a drawing', () => {
  it('maps the file\'s y-up points onto the sheet and sizes the sheet as the page', async () => {
    const svg = await svgOf('fp((1,0,0))\nle()\nr(40,0,0,30,10,60)\n');
    expect(svg).toMatch(/width="200" height="100" viewBox="0 0 200 100"/);
    expect(svg).toContain('d="M10 40L50 40L50 10L10 10Z"');
    const picture = await pixels(svg);
    expect(picture.at(30, 25)).toEqual([255, 0, 0, 255]);
    expect(picture.at(30, 60)[3]).toBe(0);
  });

  it('draws a line of no width as a hairline and scales dashes by the width, with a floor of one point', async () => {
    const svg = await svgOf('fe()\nb()\nbs(0,0,0)\nbs(10,0,0)\nld((3,2))\nlw(2)\nb()\nbs(0,5,0)\nbs(10,5,0)\nld((3,2))\nlw(0.5)\nb()\nbs(0,9,0)\nbs(10,9,0)\n');
    const widths = [...svg.matchAll(/stroke-width="([\d.]+)"/g)].map((match) => Number(match[1]));
    expect(widths).toEqual([0.25, 2, 0.5]);
    expect(svg).toContain('stroke-dasharray="6 4"');
    expect(svg).toContain('stroke-dasharray="3 2"');
  });

  it('draws a stroke as miter, round or bevel with the cap of the record, and no stroke for le()', async () => {
    const svg = await svgOf('fe()\nlc(2)\nlj(1)\nb()\nbs(0,0,0)\nbs(5,5,0)\nlc(3)\nlj(2)\nb()\nbs(0,0,0)\nbs(5,5,0)\nfp((0,0,0))\nle()\nr(1,0,0,1,0,0)\n');
    expect(svg).toContain('stroke-linecap="round" stroke-linejoin="round"');
    expect(svg).toContain('stroke-linecap="square" stroke-linejoin="bevel"');
    expect(svg).toContain('stroke="none"');
    expect(svg.match(/<path /g)).toHaveLength(3);
  });

  it('paints a linear gradient from stop 0 at the end of the axis the direction points to, for a direction pointing down', async () => {
    const svg = await svgOf('gl([(0,(1,0,0)),(1,(0,0,1))])\npgl(0,-1,0)\nfp()\nle()\nr(20,0,0,40,10,10)\n');
    // The rectangle spans y 10 to 50 in the file (sheet y 50 down to 90): stop 0 is at its bottom edge.
    expect(svg).toMatch(/<linearGradient id="g1" gradientUnits="userSpaceOnUse" x1="20" y1="90" x2="20" y2="50">/);
    const picture = await pixels(svg);
    expect(picture.at(20, 88)[0]).toBeGreaterThan(240);
    expect(picture.at(20, 52)[2]).toBeGreaterThan(230);
  });

  it('shrinks the axis of a gradient by its border, and holds the end colours beyond it', async () => {
    const svg = await svgOf('gl([(0,(1,0,0)),(1,(0,0,1))])\npgl(1,0,0.5)\nfp()\nle()\nr(40,0,0,10,0,0)\n');
    expect(svg).toMatch(/x1="30" y1="95" x2="10" y2="95"/);
  });

  it('paints a radial gradient with stop 0 at the rim and the last stop at the centre', async () => {
    const svg = await svgOf('gl([(0,(1,0,0)),(1,(0,0,1))])\npgr(0.5,0.5,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n');
    expect(svg).toMatch(/<radialGradient id="g1" gradientUnits="userSpaceOnUse" cx="30" cy="70" r="28\.284">/);
    expect(svg).toMatch(/<stop offset="0" stop-color="#0000ff"\/><stop offset="1" stop-color="#ff0000"\/>/);
    const picture = await pixels(svg);
    expect(picture.at(30, 70)[2]).toBeGreaterThan(230);
    expect(picture.at(11, 51)[0]).toBeGreaterThan(200);
  });

  it('paints a conical gradient mirrored about its reference ray: stop 0 on the ray, stop 1 on the opposite one', async () => {
    const svg = await svgOf('gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n');
    const picture = await pixels(svg);
    expect(picture.at(47, 70)[0]).toBeGreaterThan(220);
    expect(picture.at(13, 70)[2]).toBeGreaterThan(220);
    expect(picture.at(30, 55)[0]).toBeGreaterThan(90);
    expect(picture.at(30, 55)[0]).toBeLessThan(170);
  });

  it('draws a conical gradient as a smooth clipped PNG picture when conicalAsPicture is set, matching horizontal, vertical, alpha, and multi-stop geometry', async () => {
    const horizontal = await sketchToSvg(Buffer.from(HEAD + 'gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n', 'latin1'), { conicalAsPicture: true });
    expect(horizontal).toContain('<image ');
    expect(horizontal).toContain('xlink:href="data:image/png;base64,');
    // Only the clip-path carries a <path>; no 180 polygon wedges are emitted.
    expect(horizontal.match(/<path /g)).toHaveLength(1);
    const hPic = await pixels(horizontal);
    expect(hPic.at(47, 70)[0]).toBeGreaterThan(220);
    expect(hPic.at(47, 70)[2]).toBeLessThan(35);
    expect(hPic.at(13, 70)[2]).toBeGreaterThan(220);
    expect(hPic.at(13, 70)[0]).toBeLessThan(35);
    expect(hPic.at(30, 55)[0]).toBeGreaterThan(100);
    expect(hPic.at(30, 55)[0]).toBeLessThan(160);

    // Vertical direction (0, 1) points up in Sketch y-up space: top edge (sheet y=53) is stop 0 (red), bottom edge (sheet y=87) is stop 1 (blue).
    const vertical = await sketchToSvg(Buffer.from(HEAD + 'gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,0,1)\nfp()\nle()\nr(40,0,0,40,10,10)\n', 'latin1'), { conicalAsPicture: true });
    const vPic = await pixels(vertical);
    expect(vPic.at(30, 53)[0]).toBeGreaterThan(220);
    expect(vPic.at(30, 87)[2]).toBeGreaterThan(220);

    // Zero direction normalizes in SketchReader to default (0, -1) pointing down in y-up space: bottom (sheet y=87) is stop 0 (red), top (sheet y=53) is stop 1 (blue), and semi-transparent stops preserve RGBA alpha.
    const alphaSvg = await sketchToSvg(
      Buffer.from(HEAD + 'gl([(0,("RGB",1,0,0,0.5)),(0.2,("RGB",1,0,0,0.5)),(0.2,("RGB",0,1,0,0.5)),(0.35,("RGB",0,1,0,0.5)),(0.5,("RGB",0,0,1,0.5)),(0.65,("RGB",1,1,0,0.5)),(0.8,("RGB",0,1,1,0.5)),(0.9,("RGB",1,0,1,0.5)),(1,("RGB",0,0,1,0.5))])\npgc(0.5,0.5,0,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n', 'latin1'),
      { conicalAsPicture: true }
    );
    const aPic = await pixels(alphaSvg);
    expect(aPic.at(30, 87)[3]).toBeGreaterThan(100);
    expect(aPic.at(30, 87)[3]).toBeLessThan(160);
    expect(aPic.at(30, 87)[0]).toBeGreaterThan(200);
    expect(aPic.at(30, 53)[2]).toBeGreaterThan(200);
    // At t=0.5 (right edge), binary search lands on the 5th stop (blue).
    expect(aPic.at(47, 70)[2]).toBeGreaterThan(200);
    expect(aPic.at(47, 70)[0]).toBeLessThan(35);
  });

  it('caps rasterized conical bitmap dimensions, falls back to solid fill on zero-area or budget exhaustion, and ignores hidden layers', async () => {
    expect(conicalBitmapSize(0, 50)).toBeNull();
    expect(conicalBitmapSize(2000, 400)).toEqual({ width: MAX_SKETCH_CONICAL_SIDE, height: 102 });

    // Degenerate zero-height path with conical fill falls back to solid first colour without emitting a 0-height image.
    const zeroArea = await sketchToSvg(Buffer.from(HEAD + 'gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nlw(1)\nb()\nbs(10,10,0)\nbs(50,10,0)\n', 'latin1'), { conicalAsPicture: true });
    expect(zeroArea).not.toContain('<image ');
    expect(zeroArea).toContain('fill="#ff0000"');

    // Hidden layer holds 20 distinct huge cones; visible layer must still get its rasterized cone within the 4M-pixel budget.
    let body = "layer('Hidden',0,1,0,0,(0,0,0))\n";
    for (let i = 0; i < 20; i++) {
      body += `gl([(0,(${(i / 20).toFixed(2)},0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(400,0,0,400,${i},0)\n`;
    }
    body += "layer('Visible',1,1,0,0,(0,0,0))\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n";
    const visibleSvg = await sketchToSvg(Buffer.from(HEAD + body, 'latin1'), { conicalAsPicture: true });
    expect(visibleSvg.match(/<image /g)).toHaveLength(1);

    // 18 distinct 500x500 pt visible cones exceed MAX_SKETCH_CONICAL_PIXELS (16 * 512 * 512 = 4,194,304); the remaining 2 fall back to solid fill.
    let huge = '';
    for (let i = 0; i < 18; i++) {
      huge += `gl([(0,(${(i / 20).toFixed(2)},0.2,0.1)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(500,0,0,500,0,0)\n`;
    }
    const cappedSvg = await sketchToSvg(Buffer.from("##Sketch 1 2\ndocument()\nlayout((600,600),0)\nlayer('L',1,1,0,0,(0,0,0))\n" + huge, 'latin1'), { conicalAsPicture: true });
    expect(cappedSvg.match(/<image /g)).toHaveLength(16);
    expect(cappedSvg).toContain('fill="#cc331a"');

    // A rejected imageBudget charge must not leak conicalBudget pixels.
    const conicalBudget = new PictureBudget(MAX_SKETCH_CONICAL_SIDE * MAX_SKETCH_CONICAL_SIDE);
    const imageBudget = new PictureBudget(10_000);
    const pattern = {
      kind: 'conical' as const,
      stops: [
        { pos: 0, colour: { r: 1, g: 0, b: 0, a: 1 } },
        { pos: 1, colour: { r: 0, g: 0, b: 1, a: 1 } },
      ],
      cx: 0.5,
      cy: 0.5,
      dx: 1,
      dy: 0,
    };
    expect(await rasterizeConicalGradient(pattern, 500, 500, conicalBudget, imageBudget)).toBeNull();
    expect(await rasterizeConicalGradient(pattern, 20, 20, conicalBudget, imageBudget)).not.toBeNull();

    // Mask outline shapes (children[0] of M()) are never painted and must not exhaust the conical pixel budget.
    let maskSpam = '';
    for (let i = 0; i < 16; i++) {
      maskSpam += `M()\ngl([(0,(${(i / 20).toFixed(2)},0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(500,0,0,500,0,0)\nfp((0,1,0))\nle()\nr(10,0,0,10,5,5)\nM_()\n`;
    }
    maskSpam += 'gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(40,0,0,40,10,10)\n';
    const maskSpamSvg = await sketchToSvg(Buffer.from("##Sketch 1 2\ndocument()\nlayout((600,600),0)\nlayer('L',1,1,0,0,(0,0,0))\n" + maskSpam, 'latin1'), { conicalAsPicture: true });
    expect(maskSpamSvg.match(/<image /g)).toHaveLength(1);
  });

  it('produces picture-free outlineSvg and device-pixel pictureRegions in sketchToMetafileSvgs for cones and embedded images', async () => {
    const png = await sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
    const body = `bm(1)\n${png.toString('base64')}\n-\nim((10,0,0,10,5,5),1)\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nlw(1)\nr(30,0,0,30,60,20)\nfp((0,0,0))\nle()\ntxt('Hi',(120,40))\n`;
    const meta = await sketchToMetafileSvgs(Buffer.from(HEAD + body, 'latin1'));
    expect(meta.svg.match(/<image /g)).toHaveLength(2);
    expect(meta.outlineSvg).not.toBeNull();
    expect(meta.outlineSvg).not.toContain('<image ');
    expect(meta.outlineSvg).toContain('<text ');
    // The conical shape's stroke is retained in outlineSvg.
    expect(meta.outlineSvg).toContain('stroke="#000000"');
    expect(meta.pictureRegions).toHaveLength(2);
    // Device pixels are 96/72 * Sketch points; embedded image spans x 5..25, y 5..25 (sheet y 75..95).
    expect(meta.pictureRegions[0].x0).toBeCloseTo((5 * 96) / 72, 3);
    expect(meta.pictureRegions[0].x1).toBeCloseTo((25 * 96) / 72, 3);
    // Conical rectangle spans x 60..90, y 20..50 (sheet y 50..80).
    expect(meta.pictureRegions[1].x0).toBeCloseTo((60 * 96) / 72, 3);
    expect(meta.pictureRegions[1].y0).toBeCloseTo((50 * 96) / 72, 3);
    expect(meta.pictureRegions[1].x1).toBeCloseTo((90 * 96) / 72, 3);
    expect(meta.pictureRegions[1].y1).toBeCloseTo((80 * 96) / 72, 3);

    // Text-free conical drawings omit outlineSvg so serialization does not run twice.
    const noText = await sketchToMetafileSvgs(Buffer.from(HEAD + 'gl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(30,0,0,30,10,10)\n', 'latin1'));
    expect(noText.outlineSvg).toBeNull();
    expect(noText.pictureRegions).toHaveLength(1);

    // Masked pictures clip pictureRegions to the mask bounds, and a disjoint mask emits no phantom region while still stripping <image> from outlineSvg.
    const masked = await sketchToMetafileSvgs(
      Buffer.from(HEAD + "M()\ne(10,0,0,10,20,20)\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(180,0,0,80,10,10)\nM_()\nfp((0,0,0))\nle()\ntxt('Hi',(120,40))\n", 'latin1')
    );
    expect(masked.pictureRegions).toHaveLength(1);
    expect(masked.pictureRegions[0].x0).toBeCloseTo((10 * 96) / 72, 3);
    expect(masked.pictureRegions[0].x1).toBeCloseTo((30 * 96) / 72, 3);
    expect(masked.pictureRegions[0].y0).toBeCloseTo((70 * 96) / 72, 3);
    expect(masked.pictureRegions[0].y1).toBeCloseTo((90 * 96) / 72, 3);

    const disjoint = await sketchToMetafileSvgs(
      Buffer.from(HEAD + "M()\ne(10,0,0,10,20,20)\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(40,0,0,40,100,40)\nM_()\nfp((0,0,0))\nle()\ntxt('Hi',(120,40))\n", 'latin1')
    );
    expect(disjoint.pictureRegions).toHaveLength(0);
    expect(disjoint.outlineSvg).not.toBeNull();
    expect(disjoint.outlineSvg).not.toContain('<image ');

    // Multi-page sK1 drawings clip page 1 pictureRegions at page 1's boundary so they cannot spill into page 2.
    const multiPage = await sketchToMetafileSvgs(
      Buffer.from(
        "##sK1 1 2\ndocument()\nlayout('',(100,100),0)\npage()\nlayer('a',1,1,0,0,(0,0,0))\ngl([(0,(1,0,0)),(1,(0,0,1))])\npgc(0.5,0.5,1,0)\nfp()\nle()\nr(100,0,0,40,80,20)\npage('b','',(100,100),0)\nlayer('b',1,1,0,0,(0,0,0))\nfp((0,0,0))\nle()\ntxt('P2',(20,40))\n",
        'latin1'
      )
    );
    expect(multiPage.pictureRegions).toHaveLength(1);
    expect(multiPage.pictureRegions[0].x0).toBeCloseTo((80 * 96) / 72, 3);
    expect(multiPage.pictureRegions[0].x1).toBeCloseTo((100 * 96) / 72, 3);
  });

  it('draws gradients as their first colour for a target that writes no fills', async () => {
    const svg = await svgOf('gl([(0,(1,0,0)),(1,(0,0,1))])\npgl(0,-1,0)\nfp()\nle()\nr(20,0,0,40,10,10)\n', HEAD, true);
    expect(svg).not.toContain('Gradient');
    expect(svg).toContain('fill="#ff0000"');
    expect(svg.match(/<path /g)).toHaveLength(1);
  });

  it('clips what follows the mask of a mask group to the mask, and leaves out the mask itself', async () => {
    const svg = await svgOf('M()\ne(10,0,0,10,50,50)\nfp((0,0,1))\nle()\nr(100,0,0,100,0,0)\nM_()\n');
    const picture = await pixels(svg);
    expect(picture.at(50, 50)).toEqual([0, 0, 255, 255]);
    expect(picture.at(5, 5)[3]).toBe(0);
    expect(svg.match(/<path/g)).toHaveLength(2);
  });

  it('draws even-odd: the hole of an object with two sub-paths shows what is under it', async () => {
    const svg = await svgOf('fp((0,0,0))\nle()\nb()\nbs(0,0,0)\nbs(40,0,0)\nbs(40,40,0)\nbs(0,40,0)\nbC()\nbn()\nbs(10,10,0)\nbs(30,10,0)\nbs(30,30,0)\nbs(10,30,0)\nbC()\n');
    const picture = await pixels(svg);
    expect(picture.at(5, 95)).toEqual([0, 0, 0, 255]);
    expect(picture.at(20, 80)[3]).toBe(0);
  });

  it('skips a hidden layer, a guide layer and an object outside the sheet', async () => {
    const svg = await svgOf("fp((0,0,0))\nle()\nr(10,0,0,10,0,0)\nlayer('H',0,1,0,0,(0,0,0))\nr(50,0,0,50,0,0)\nguidelayer('G',1,0,0,1,(0,0,1))\nr(50,0,0,50,50,0)\n");
    expect(svg.match(/<path/g)).toHaveLength(1);
  });

  it('sets text with its matrix and alignment, flipping the text-local y axis', async () => {
    const svg = await svgOf("fp((0,0,0))\nFn('Times-BoldItalic')\nFs(10)\ntxt('A<B&C',(20,30),1,0)\n");
    expect(svg).toContain('transform="matrix(1 0 0 1 20 70)"');
    expect(svg).toContain('text-anchor="middle"');
    expect(svg).toContain('font-weight="bold" font-style="italic"');
    expect(svg).toContain('font-size="10"');
    expect(svg).toContain('A&lt;B&amp;C');
    expect(svg).toMatch(/font-family="Times, /);
  });

  it('draws arrow heads at the ends of an open path, and none on a closed one', async () => {
    const open = await svgOf('fe()\nlw(2)\nla2(([(6,0),(0,3),(0,-3)],1))\nb()\nbs(10,50,0)\nbs(50,50,0)\n');
    // The tip lies 6 times the line width past the end node (50, 50), in the direction of the line.
    expect(open).toContain('M62 50L50 44L50 56Z');
    const closed = await svgOf('fe()\nlw(2)\nla2(([(6,0),(0,3),(0,-3)],1))\nb()\nbs(10,50,0)\nbs(50,50,0)\nbs(50,70,0)\nbC()\n');
    expect(closed.match(/<path/g)).toHaveLength(1);
  });

  it('places a picture so that its top row is at local y = height, and reads PNG and Netpbm pictures', async () => {
    const png = await sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]), { raw: { width: 2, height: 2, channels: 3 } }).png().toBuffer();
    const base64 = png.toString('base64').replace(/(.{76})/g, '$1\n');
    const svg = await svgOf(`bm(1)\n${base64}\n-\nim((20,0,0,20,10,10),1)\n`);
    const picture = await pixels(svg);
    expect(near(picture.at(20, 60), [255, 0, 0])).toBe(true);
    expect(near(picture.at(40, 60), [0, 255, 0])).toBe(true);
    expect(near(picture.at(20, 80), [0, 0, 255])).toBe(true);
    expect(near(picture.at(40, 80), [255, 255, 0])).toBe(true);
    const ppm = Buffer.concat([Buffer.from('P6\n# a comment\n2 2\n255\n'), Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])]);
    const fromPpm = await pixels(await svgOf(`bm(2)\n${ppm.toString('base64')}\n-\nim((20,0,0,20,10,10),2)\n`));
    expect(near(fromPpm.at(20, 60), [255, 0, 0])).toBe(true);
    expect(near(fromPpm.at(40, 80), [255, 255, 0])).toBe(true);
  });

  it('sizes the sheet to the drawing when the file states no page, and refuses an empty drawing', async () => {
    const svg = await svgOf('fp((0,0,0))\nle()\nr(86,0,0,83,10,20)\n', '##Sketch 1 0\ndocument()\nlayer(\'L\',1,1,0,0)\nguess_cont()\n');
    expect(svg).toMatch(/width="86" height="83"/);
    expect(svg).toContain('d="M0 83L86 83L86 0L0 0Z"');
    await expect(svgOf('', '##Sketch 1 0\ndocument()\nlayer(\'L\',1,1,0,0)\n')).rejects.toBeInstanceOf(UnprocessableCadInputError);
  });

  it('lays the pages of an sK1 drawing side by side, 30 points apart, each cut to its page', async () => {
    const svg = await sketchToSvg(
      Buffer.from("##sK1 1 2\ndocument()\nlayout('',(100,50),0)\npage()\nlayer('a',1,1,0,0,(0,0,0))\nfp((1,0,0))\nle()\nr(10,0,0,10,0,0)\npage('b','',(80,60),0)\nlayer('b',1,1,0,0,(0,0,0))\nfp((0,0,1))\nle()\nr(10,0,0,10,0,0)\n")
    );
    expect(svg).toMatch(/width="210" height="60" viewBox="0 0 210 60"/);
    const picture = await pixels(svg);
    expect(picture.at(5, 45)).toEqual([255, 0, 0, 255]);
    expect(picture.at(135, 55)).toEqual([0, 0, 255, 255]);
  });
});

describe('compressed drawings and the bounds', () => {
  const text = HEAD + 'fp((1,0,0))\nle()\nr(20,0,0,10,5,5)\n';
  const BZIP2 =
    'QlpoOTFBWSZTWVZez+cAAAXfgAAQWGR2AAAECAAvT9YgIABUQp+k1MgyNAaPU9QanpR6nqeo0MgDTQrmA2wye56U9HGbKZxlYhQBCBEEGSBS0JkBtQSxqsDAB3SpYqNVPXaHlgb9NH5FV0lm5fi7kinChIKy9n84';

  it('reads a drawing inside a gzip or a bzip2 wrapper as the plain file', () => {
    const plain = readSketch(Buffer.from(text));
    expect(readSketch(zlib.gzipSync(Buffer.from(text)))).toEqual(plain);
    const bzipped = readSketch(Buffer.from(BZIP2, 'base64'));
    expect(shapesOf(bzipped)).toHaveLength(1);
    expect(bzipped.pages[0]).toMatchObject({ width: 50, height: 40 });
  });

  it('refuses a damaged wrapper with a 422 and a wrapper that inflates past the ratio with the size limit error', () => {
    const damaged = zlib.gzipSync(Buffer.from(text));
    damaged[damaged.length - 6] ^= 0xff;
    expect(() => readSketch(damaged)).toThrow(UnprocessableCadInputError);
    expect(() => readSketch(Buffer.from('BZh91AY&SYxxxxxxxxxxxx'))).toThrow(UnprocessableCadInputError);
    const bomb = zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024, 0x0a), { level: 9 });
    expect(() => readSketch(bomb)).toThrow(DecompressionLimitError);
  });

  it.each([
    ['a file that is the magic and nothing more', '##sK1 '],
    ['a file with the header and no drawing', '##Sketch 1 2\n'],
    ['another header', '##Sketch 2 0\ndocument()\n'],
    ['an SVG', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['a text', 'hello\n'],
  ])('refuses %s with a 422', (_, content) => {
    const failure = (() => {
      try {
        readSketch(Buffer.from(content));
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(failure).toBeInstanceOf(UnprocessableCadInputError);
    expect((failure as UnprocessableCadInputError).status).toBe(422);
  });

  it('drops a picture whose data ends the file and a text whose lines end it, and keeps the rest', () => {
    const drawing = readSketch(Buffer.from(HEAD + 'r(1,0,0,1,0,0)\ntxt(3,(1,1))\nonly one line\n'));
    expect(shapesOf(drawing)).toHaveLength(1);
    expect(drawing.pages[0].layers[0].children.filter((node) => node.kind === 'text')).toHaveLength(0);
    const cut = readSketch(Buffer.from(HEAD + 'r(1,0,0,1,0,0)\nbm(1)\naaaa\n'));
    expect(shapesOf(cut)).toHaveLength(1);
  });

  it('refuses a drawing nested deeper than the limit and one with more pages than the limit', () => {
    expect(() => read('G()\n'.repeat(MAX_SKETCH_DEPTH + 1))).toThrow(PayloadLimitError);
    expect(() => read('G()\n'.repeat(MAX_SKETCH_DEPTH) + 'r(1,0,0,1,0,0)\n')).not.toThrow();
    expect(() => readSketch(Buffer.from("##sK1 1 2\ndocument()\n" + "page()\n".repeat(MAX_SKETCH_PAGES + 1)))).toThrow(PayloadLimitError);
  });

  it('refuses a drawing with more path nodes than the limit', () => {
    const nodes = 'bs(1,2,0)\n'.repeat(MAX_SKETCH_NODES + 1);
    expect(() => read('b()\n' + nodes)).toThrow(PayloadLimitError);
  });

  it('refuses a file larger than the size limit once the wrapper is removed', () => {
    expect(() => readSketch(Buffer.concat([Buffer.from(HEAD), Buffer.alloc(MAX_SKETCH_BYTES, 0x20)]))).toThrow(DecompressionLimitError);
  });

  it('never evaluates a line: a record that is code is skipped and the drawing around it is read', () => {
    const drawing = read('__import__("os").system("true")\nr(1,0,0,1,0,0)\nfp(open("/etc/passwd"))\nr(1,0,0,1,5,5)\n');
    expect(shapesOf(drawing)).toHaveLength(2);
    expect([...drawing.losses]).toContain('lines that are not records of the format were skipped');
  });
});
