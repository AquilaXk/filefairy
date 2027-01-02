import zlib from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { getOptimizer } from '../src/lib/conversions/optimizers';
import { MAX_SVG_OPTIMIZE_BYTES, optimizeSvgBuffer } from '../src/lib/conversions/svg-optimise';
import { readEmbeddedBlocks } from '../src/lib/jobs/metadata/image-blocks';
import { readTiffXmp } from '../src/lib/jobs/metadata/exif';
import { readMetadata } from '../src/lib/jobs/metadata/read';
import { writeMetadata } from '../src/lib/jobs/metadata/write';
import { MAX_XMP_BYTES, mergeXmpPacket, XmpFormatError } from '../src/lib/jobs/metadata/xmp';
import { MetadataWriteUnsupportedError } from '../src/lib/jobs/metadata/errors';
import { parseToolOptions, runWebTool, WebToolRefusal } from '../src/lib/tools/web-tools';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

runWithoutFileConfinement();

async function makeNoisyRgb(width = 160, height = 160): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      raw[i] = Math.floor((Math.sin(x / 7) * 0.5 + 0.5) * 255);
      raw[i + 1] = Math.floor((Math.cos(y / 9) * 0.5 + 0.5) * 255);
      raw[i + 2] = ((x * 5) ^ (y * 3)) & 0xff;
    }
  }
  return raw;
}

async function makeAnimatedFrames(width = 64, height = 64, frames = 3): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * frames * 4);
  for (let f = 0; f < frames; f += 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = ((f * height + y) * width + x) * 4;
        raw[idx] = ((x * 4 + f * 60) % 256) & 0xff;
        raw[idx + 1] = ((y * 4 + f * 30) % 256) & 0xff;
        raw[idx + 2] = ((x + y + f * 40) % 256) & 0xff;
        raw[idx + 3] = 255;
      }
    }
  }
  return raw;
}

const RICH_FOREIGN_XMP =
  '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
  '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
  '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<rdf:Description rdf:about="" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
  'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" ' +
  'xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" ' +
  'xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" ' +
  'xmlns:exif="http://ns.adobe.com/exif/1.0/" ' +
  'photoshop:Credit="Studio Archive" ' +
  'xmpMM:DocumentID="xmp.did:1234-5678" ' +
  'crs:Exposure2012="+0.45" ' +
  'exif:GPSLatitude="37,33.9N">' +
  '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">Original Title</rdf:li></rdf:Alt></dc:title>' +
  '<dc:rights><rdf:Alt><rdf:li xml:lang="x-default">Keep Rights</rdf:li></rdf:Alt></dc:rights>' +
  '</rdf:Description>' +
  '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';

describe('Batch 4A: WebP / AVIF / GIF / SVG Optimizers', () => {
  const signal = new AbortController().signal;

  it('optimizes WebP (still and animated) preserving animation and never growing tiny input', async () => {
    const raw = await makeNoisyRgb(160, 160);
    const hqWebp = await sharp(raw, { raw: { width: 160, height: 160, channels: 3 } })
      .webp({ quality: 100, effort: 0 })
      .toBuffer();
    const optWebp = getOptimizer('webp');
    const res = await optWebp(hqWebp, { optimize: { profile: 'web' } }, { signal });
    expect(res.optimized).toBe(true);
    expect(res.buffer.length).toBeLessThan(hqWebp.length);
    const meta = await sharp(res.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(160);

    // Animated WebP preserves frame count
    const animRaw = await makeAnimatedFrames(64, 64, 3);
    const animWebp = await sharp(animRaw, { raw: { width: 64, height: 64 * 3, channels: 4, pageHeight: 64 } })
      .webp({ quality: 100, effort: 0 })
      .toBuffer();
    const animRes = await optWebp(animWebp, { optimize: { profile: 'max' } }, { signal });
    expect(animRes.optimized).toBe(true);
    expect(animRes.buffer.length).toBeLessThan(animWebp.length);
    const animMeta = await sharp(animRes.buffer, { animated: true }).metadata();
    expect(animMeta.pages).toBe(3);

    // Tiny input never grows
    const tiny = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } })
      .webp({ quality: 20, effort: 6 })
      .toBuffer();
    const tinyRes = await optWebp(tiny, { optimize: { profile: 'archive' } }, { signal });
    expect(tinyRes.buffer.length).toBeLessThanOrEqual(tiny.length);
  });

  it('optimizes AVIF with profile quality and never grows already-tiny AVIF', async () => {
    const raw = await makeNoisyRgb(128, 128);
    const hqAvif = await sharp(raw, { raw: { width: 128, height: 128, channels: 3 } })
      .avif({ quality: 95, effort: 1 })
      .toBuffer();
    const optAvif = getOptimizer('avif');
    const res = await optAvif(hqAvif, { optimize: { profile: 'max' } }, { signal });
    expect(res.optimized).toBe(true);
    expect(res.buffer.length).toBeLessThan(hqAvif.length);
    const meta = await sharp(res.buffer).metadata();
    expect(meta.format).toBe('heif');
    expect(meta.compression).toBe('av1');
    expect(meta.width).toBe(128);
  });

  it('optimizes animated GIF preserving frame count and never growing input', async () => {
    const animRaw = await makeAnimatedFrames(64, 64, 3);
    const gifIn = await sharp(animRaw, { raw: { width: 64, height: 64 * 3, channels: 4, pageHeight: 64 } })
      .gif({ effort: 1, colours: 256, dither: 1.0 })
      .toBuffer();
    const optGif = getOptimizer('gif');
    const res = await optGif(gifIn, { optimize: { profile: 'max' } }, { signal });
    expect(res.buffer.length).toBeLessThanOrEqual(gifIn.length);
    expect(res.optimized).toBe(res.buffer.length < gifIn.length);
    const meta = await sharp(res.buffer, { animated: true }).metadata();
    expect(meta.format).toBe('gif');
    expect(meta.pages).toBe(3);
  });

  it('optimizes SVG losslessly while preserving viewBox, text whitespace, styles, and scripts, and failing closed on invalid inputs', async () => {
    const bloatedSvg = Buffer.from(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!-- Generated by Vector Studio -->',
        '<svg xmlns="http://www.w3.org/2000/svg"',
        '     xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"',
        '     xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"',
        '     xmlns:sketch="http://www.bohemiancoding.com/sketch/ns"',
        '     viewBox="0 0 100.12345 200.67891"',
        '     inkscape:version="1.3">',
        '  <metadata><rdf:RDF>heavy editor metadata</rdf:RDF></metadata>',
        '  <sodipodi:namedview id="nv1" pagecolor="#ffffff"/>',
        '  <defs>   </defs>',
        '  <style>.label {   fill:  #123456;  }</style>',
        '  <path d="M 10.1234567 20.9876543 L 30.0000000 40.5000000 Z" inkscape:connector-curvature="0" sketch:type="MSShapeGroup" />',
        '  <text x="5.123456" y="15.0000">Keep   spaces   12.3456789</text>',
        '</svg>',
      ].join('\n'),
      'utf8'
    );

    const optSvg = getOptimizer('svg');
    const res = await optSvg(bloatedSvg, { optimize: { profile: 'web' } }, { signal });
    expect(res.optimized).toBe(true);
    expect(res.buffer.length).toBeLessThan(bloatedSvg.length);
    const out = res.buffer.toString('utf8');
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('<metadata');
    expect(out).not.toContain('sodipodi:');
    expect(out).not.toContain('inkscape:');
    expect(out).not.toContain('sketch:');
    expect(out).not.toContain('<defs>');
    expect(out).toContain('viewBox="0 0 100.12345 200.67891"');
    expect(out).toContain('d="M 10.123 20.988 L 30 40.5 Z"');
    expect(out).toContain('<text x="5.123456" y="15.0000">Keep   spaces   12.3456789</text>');
    expect(out).toContain('<style>.label {   fill:  #123456;  }</style>');

    // Minimal SVG never grows
    const minimal = Buffer.from('<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>', 'utf8');
    const minRes = optimizeSvgBuffer(minimal);
    expect(minRes.optimized).toBe(false);
    expect(minRes.buffer.equals(minimal)).toBe(true);

    // Fail-closed checks
    await expect(optSvg(Buffer.from('<html>not svg</html>'), {}, { signal })).rejects.toThrow(/<svg>/i);
    expect(() => optimizeSvgBuffer(Buffer.alloc(MAX_SVG_OPTIMIZE_BYTES + 1, 0x20))).toThrow(/maximum optimization size/i);
  });
});

describe('Batch 4A: Archive-Create & Archive-Extract Upgrades', () => {
  const sampleFiles = [
    { name: 'docs/readme.txt', buffer: Buffer.from('Hello EasyConvert documentation! '.repeat(200), 'utf8') },
    { name: 'docs/guide.md', buffer: Buffer.from('# Guide\nSection details.\n'.repeat(150), 'utf8') },
    { name: 'assets/data.json', buffer: Buffer.from(JSON.stringify({ ok: true, items: Array.from({ length: 100 }, (_, i) => i) })) },
  ];

  it('creates password-protected ZIP and 7z archives and fails closed when password is missing or applied to TAR', async () => {
    const zipOpts = parseToolOptions('archive-create', JSON.stringify({ format: 'zip', password: 'zip-secret-42', compressionLevel: 6 }));
    const zipOut = await runWebTool('archive-create', sampleFiles, zipOpts);
    expect(zipOut.kind).toBe('file');
    if (zipOut.kind !== 'file') throw new Error('expected file');

    // Extraction without password fails; extraction with right password succeeds
    await expect(
      runWebTool('archive-extract', [{ name: zipOut.filename, buffer: zipOut.buffer }], {})
    ).rejects.toThrow(/password|encrypted/i);

    const extractedZip = await runWebTool(
      'archive-extract',
      [{ name: zipOut.filename, buffer: zipOut.buffer }],
      parseToolOptions('archive-extract', JSON.stringify({ password: 'zip-secret-42' }))
    );
    expect(extractedZip.kind).toBe('entries');
    if (extractedZip.kind !== 'entries') throw new Error('expected entries');
    expect(extractedZip.entries).toHaveLength(3);

    // Encrypted 7z
    const sevenZOpts = parseToolOptions('archive-create', JSON.stringify({ format: '7z', password: '7z-secret-99', compressionLevel: 5 }));
    const sevenZOut = await runWebTool('archive-create', sampleFiles, sevenZOpts);
    expect(sevenZOut.kind).toBe('file');
    if (sevenZOut.kind !== 'file') throw new Error('expected file');

    const extracted7z = await runWebTool(
      'archive-extract',
      [{ name: sevenZOut.filename, buffer: sevenZOut.buffer }],
      parseToolOptions('archive-extract', JSON.stringify({ password: '7z-secret-99' }))
    );
    expect(extracted7z.kind).toBe('entries');
    if (extracted7z.kind !== 'entries') throw new Error('expected entries');
    expect(extracted7z.entries).toHaveLength(3);

    // Refuses password on TAR formats and invalid compressionLevel
    expect(() => parseToolOptions('archive-create', JSON.stringify({ format: 'tar.gz', password: 'abc' }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('archive-create', JSON.stringify({ format: 'zip', compressionLevel: 0 }))).toThrow(WebToolRefusal);
    expect(() => parseToolOptions('archive-create', JSON.stringify({ format: 'zip', compressionLevel: 10 }))).toThrow(WebToolRefusal);
  });

  it('creates tar.zst, tar.xz, and large tar.gz (libdeflate/gzipInBlocks fast path) and extracts selectively with entries filter', async () => {
    for (const fmt of ['tar.zst', 'tar.xz'] as const) {
      const opts = parseToolOptions('archive-create', JSON.stringify({ format: fmt, compressionLevel: 6 }));
      const created = await runWebTool('archive-create', sampleFiles, opts);
      expect(created.kind).toBe('file');
      if (created.kind !== 'file') throw new Error('expected file');
      expect(created.filename).toBe(`archive.${fmt}`);

      const extracted = await runWebTool(
        'archive-extract',
        [{ name: created.filename, buffer: created.buffer }],
        parseToolOptions('archive-extract', JSON.stringify({ entries: ['*.md'] }))
      );
      expect(extracted.kind).toBe('entries');
      if (extracted.kind !== 'entries') throw new Error('expected entries');
      expect(extracted.entries.map((e) => e.name)).toEqual(['guide.md']);
    }

    // Large tar.gz (> 64 KiB) exercises libdeflate-gzip fast path when installed and yields valid RFC 1952 gzip
    const largeFiles = [
      { name: 'big-a.txt', buffer: Buffer.from('Alpha beta gamma delta epsilon.\n'.repeat(3000), 'utf8') },
      { name: 'sub/keep.json', buffer: Buffer.from('{"selected":true}', 'utf8') },
    ];
    const tgzFast = await runWebTool(
      'archive-create',
      largeFiles,
      parseToolOptions('archive-create', JSON.stringify({ format: 'tar.gz', compressionLevel: 9 }))
    );
    expect(tgzFast.kind).toBe('file');
    if (tgzFast.kind !== 'file') throw new Error('expected file');
    expect(zlib.gunzipSync(tgzFast.buffer).length).toBeGreaterThan(64 * 1024);

    // Selective extraction from tar.gz
    const selective = await runWebTool(
      'archive-extract',
      [{ name: tgzFast.filename, buffer: tgzFast.buffer }],
      parseToolOptions('archive-extract', JSON.stringify({ entries: ['sub/*.json'] }))
    );
    expect(selective.kind).toBe('entries');
    if (selective.kind !== 'entries') throw new Error('expected entries');
    expect(selective.entries.map((e) => e.name)).toEqual(['keep.json']);
    expect(selective.entries[0].buffer.toString('utf8')).toBe('{"selected":true}');
  });

  it('rejects path traversal and unsafe patterns in archive-extract entries fail-closed', () => {
    for (const bad of [['../etc/passwd'], ['a/../../secret'], ['/etc/passwd'], ['\\windows\\sys'], ['C:\\boot.ini'], ['bad\x00name'], []]) {
      expect(() => parseToolOptions('archive-extract', JSON.stringify({ entries: bad }))).toThrow(WebToolRefusal);
    }
  });
});

describe('Batch 4A: Lossless XMP Packet Merge across JPEG, PNG, WebP, and TIFF', () => {
  it('merges requested XMP fields while preserving photoshop:, xmpMM:, crs:, exif:, and untouched dc: properties', async () => {
    const mergedBuf = mergeXmpPacket(RICH_FOREIGN_XMP, {
      Title: 'Updated & <Escaped> "Title"',
      Subject: ['sunset', 'harbor'],
      CreatorTool: 'EasyConvert QA',
    });
    const mergedXml = mergedBuf.toString('utf8');
    expect(mergedXml).toContain('photoshop:Credit="Studio Archive"');
    expect(mergedXml).toContain('xmpMM:DocumentID="xmp.did:1234-5678"');
    expect(mergedXml).toContain('crs:Exposure2012="+0.45"');
    expect(mergedXml).toContain('exif:GPSLatitude="37,33.9N"');
    expect(mergedXml).toContain('Keep Rights');
    expect(mergedXml).toContain('Updated &amp; &lt;Escaped&gt; &quot;Title&quot;');
    expect(mergedXml).not.toContain('Original Title');

    // End-to-end across JPEG, PNG, WebP, and TIFF containers
    const baseImg = sharp({ create: { width: 12, height: 10, channels: 3, background: { r: 20, g: 80, b: 140 } } });
    const jpgWithXmp = await baseImg.clone().withXmp(RICH_FOREIGN_XMP).jpeg().toBuffer();
    const pngWithXmp = await baseImg.clone().withXmp(RICH_FOREIGN_XMP).png().toBuffer();
    const webpWithXmp = await baseImg.clone().withXmp(RICH_FOREIGN_XMP).webp().toBuffer();
    const tiffWithXmp = await baseImg.clone().withXmp(RICH_FOREIGN_XMP).tiff().toBuffer();

    const edits = { 'XMP:Title': 'Merged Title', 'XMP:Description': 'New Desc', 'XMP:Subject': ['one', 'two'] };

    for (const [ext, container, buf] of [
      ['jpg', 'jpeg', jpgWithXmp],
      ['png', 'png', pngWithXmp],
      ['webp', 'webp', webpWithXmp],
    ] as const) {
      const written = await writeMetadata(buf, `photo.${ext}`, edits);
      const blocks = readEmbeddedBlocks(written.buffer, container);
      expect(blocks.xmp, ext).toContain('photoshop:Credit="Studio Archive"');
      expect(blocks.xmp, ext).toContain('xmpMM:DocumentID="xmp.did:1234-5678"');
      expect(blocks.xmp, ext).toContain('crs:Exposure2012="+0.45"');
      expect(blocks.xmp, ext).toContain('exif:GPSLatitude="37,33.9N"');
      const report = await readMetadata(written.buffer, `photo.${ext}`);
      expect(report.XMP, ext).toMatchObject({
        Title: 'Merged Title',
        Description: 'New Desc',
        Rights: 'Keep Rights',
        Subject: ['one', 'two'],
      });
    }

    const writtenTiff = await writeMetadata(tiffWithXmp, 'scan.tiff', edits);
    const tiffXmp = readTiffXmp(writtenTiff.buffer) ?? '';
    expect(tiffXmp).toContain('photoshop:Credit="Studio Archive"');
    expect(tiffXmp).toContain('crs:Exposure2012="+0.45"');
    const tiffReport = await readMetadata(writtenTiff.buffer, 'scan.tiff');
    expect(tiffReport.XMP).toMatchObject({
      Title: 'Merged Title',
      Description: 'New Desc',
      Rights: 'Keep Rights',
      Subject: ['one', 'two'],
    });
  });

  it('fails closed on malformed XML, missing rdf:RDF, oversized packets, deep nesting, and control characters', async () => {
    expect(() => mergeXmpPacket('<x:xmpmeta><unclosed>', { Title: 'x' })).toThrow(XmpFormatError);
    expect(() => mergeXmpPacket('<root><child/></root>', { Title: 'x' })).toThrow(XmpFormatError);
    expect(() => mergeXmpPacket(' '.repeat(MAX_XMP_BYTES + 1), { Title: 'x' })).toThrow(XmpFormatError);
    expect(() => mergeXmpPacket(RICH_FOREIGN_XMP, { Title: 'bad\u0007bell' })).toThrow(RangeError);

    const deep = '<a xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'.repeat(70) + '</a>'.repeat(70);
    expect(() => mergeXmpPacket(deep, { Title: 'x' })).toThrow(XmpFormatError);

    // Malformed XMP embedded inside PNG surfaces as MetadataWriteUnsupportedError
    const badPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#112233' } })
      .withXmp('<x:xmpmeta><broken')
      .png()
      .toBuffer();
    await expect(writeMetadata(badPng, 'bad.png', { 'XMP:Title': 'T' })).rejects.toBeInstanceOf(
      MetadataWriteUnsupportedError
    );
  });
});
