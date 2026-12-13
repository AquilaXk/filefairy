import { describe, expect, it, vi } from 'vitest';
import * as zlib from 'node:zlib';
import JSZip from 'jszip';
import { type ArchiveExtractionLimits } from '../src/lib/conversions/archive-extraction-safety';
import { readValidatedZipEntry, readZipDirectory, readZipEntries, validateZipArchive } from '../src/lib/conversions/archive-zip-reader';
import { openDwfDocumentStream } from '../src/lib/conversions/cad-dwf-reader';
import { PackageArchive } from '../src/lib/conversions/vendor/ezdwf/dwf-archive';
import { defaultParseOptions } from '../src/lib/conversions/vendor/ezdwf/dwf-options';
import { DwfError } from '../src/lib/conversions/vendor/ezdwf/dwf-error';
import { detectFormat } from '../src/lib/conversions/vendor/ezdwf/dwf-format';
import { inspectPackage } from '../src/lib/conversions/vendor/ezdwf/dwf-package';
import { inspectDwfx } from '../src/lib/conversions/vendor/ezdwf/dwfx-parser';
import { adler32, EXPECTED_DICTIONARY_ADLER32, w2dZlibDictionary } from '../src/lib/conversions/vendor/ezdwf/w2d-compression';
import { decodeW2d } from '../src/lib/conversions/vendor/ezdwf/w2d-decoder';
import { normalizeStream } from '../src/lib/conversions/vendor/ezdwf/normalized';
import { CadExpansionLimitError, DecompressionLimitError, UnprocessableCadInputError } from '../src/lib/types';

/*
 * The translation of the ezdwf parser (src/lib/conversions/vendor/ezdwf/, MIT, see its PROVENANCE.md). The streams below are written by hand
 * from the W2D record layouts, so each expectation is the value the layout gives and not what the decoder answered.
 */
const options = defaultParseOptions();
const ascii = (text: string): Uint8Array => Buffer.from(text, 'latin1');
const concat = (...parts: Uint8Array[]): Uint8Array => Buffer.concat(parts);
const i32 = (value: number): Uint8Array => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};

describe('W2D zlib dictionary', () => {
  it('has the length and Adler-32 the zlib streams of W2D name', () => {
    const dictionary = w2dZlibDictionary();
    expect(dictionary.length).toBe(11_476);
    expect(adler32(dictionary)).toBe(EXPECTED_DICTIONARY_ADLER32);
  });
});

describe('decodeW2d', () => {
  it('reads the ASCII records and the rendition state of the entities', () => {
    const stream = decodeW2d(
      ascii("(W2D V06.00)(Layer 4 'Walls')(Color 255 0 0 255)(LineWeight 7)(Line 0 0 100 50)(Polygon 3 0 0 10 0 10 10)(Circle 5 5 3)(Text 1 2 'Hi')"),
      'sheet.w2d',
      options
    );
    expect(stream.version).toBe('06.00');
    expect(stream.entities.map((entity) => entity.geometry.kind)).toEqual(['line', 'polygon', 'circle', 'text']);
    expect(stream.entities.at(0)!.geometry).toEqual({ kind: 'line', start: { x: 0, y: 0 }, end: { x: 100, y: 50 } });
    expect(stream.entities.at(1)!.geometry).toEqual({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }] });
    expect(stream.entities.at(2)!.geometry).toEqual({ kind: 'circle', center: { x: 5, y: 5 }, radius: 3, startAngle: 0, endAngle: 65_536 });
    expect(stream.entities.at(3)!.geometry).toMatchObject({ kind: 'text', position: { x: 1, y: 2 }, text: 'Hi' });
    expect(stream.entities.at(0)!.rendition.color).toEqual([255, 0, 0, 255]);
    expect(stream.entities.at(0)!.rendition.line.weight).toBe(7);
    expect(stream.entities.at(0)!.rendition.layer).toEqual({ number: 4, name: 'Walls' });
    expect(stream.entities.at(0)!.rendition).toBe(stream.entities.at(1)!.rendition);
    expect(stream.logicalBounds).toEqual([0, 0, 100, 50]);
  });

  it('reads binary 32-bit relative lines from the current point', () => {
    const stream = decodeW2d(concat(ascii('(DWF V00.55)'), ascii('O'), i32(100), i32(200), ascii('l'), i32(5), i32(-5), i32(10), i32(10)), 'legacy.dwf', options);
    expect(stream.sourceFormat).toBe('legacy_dwf');
    expect(stream.entities.at(0)!.geometry).toEqual({ kind: 'line', start: { x: 105, y: 195 }, end: { x: 115, y: 205 } });
  });

  it('expands a zlib wrapper with the preset dictionary and maps the entity to the wrapper', () => {
    const inner = ascii('(Line 1 2 3 4)');
    const deflated = zlib.deflateSync(inner, { dictionary: Buffer.from(w2dZlibDictionary()) });
    const wrapper = concat(ascii('{'), i32(0).subarray(0, 4), Uint8Array.of(0x11, 0x00), deflated, ascii('}'));
    const header = ascii('(W2D V06.00)');
    const stream = decodeW2d(concat(header, wrapper), 'z.w2d', options);
    expect(stream.compressedBlocks).toBe(1);
    expect(stream.entities).toHaveLength(1);
    expect(stream.entities.at(0)!.geometry).toEqual({ kind: 'line', start: { x: 1, y: 2 }, end: { x: 3, y: 4 } });
    expect(stream.entities.at(0)!.source.compressionDepth).toBe(1);
    expect(stream.entities.at(0)!.source.offset).toBe(header.length);
  });

  it('keeps the entities before an unknown opcode and says so', () => {
    const stream = decodeW2d(concat(ascii('(W2D V06.00)(Line 0 0 1 1)'), Uint8Array.of(0x01)), 'cut.w2d', options);
    expect(stream.entities).toHaveLength(1);
    expect(stream.complete).toBe(false);
    expect(stream.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['W2D_STREAM_TRUNCATED']);
  });

  it('refuses a stream with no header, an unsupported version and a record past the limit', () => {
    expect(() => decodeW2d(ascii('(Line 0 0 1 1)'), 'x', options)).toThrow(DwfError);
    expect(() => decodeW2d(ascii('(W2D V07.00)'), 'x', options)).toThrow(/recognized but unsupported/);
    expect(() => decodeW2d(ascii('(W2D V06.00)(Line 0 0 1 1)(Line 0 0 1 1)'), 'x', { ...options, maxW2dRecords: 2 })).toThrow(/more than 2 records/);
    expect(() => decodeW2d(ascii('(W2D V06.00)(Polyline 2000 0 0)'), 'x', { ...options, maxW2dPointsPerEntity: 100 })).toThrow(/exceeding configured limit 100/);
  });

  it('refuses nesting past the limit of an extended record', () => {
    expect(() => decodeW2d(ascii(`(W2D V06.00)${'('.repeat(200)}${')'.repeat(200)}`), 'x', options)).toThrow(/nesting depth/);
  });
});

describe('normalizeStream', () => {
  it('moves a drawing that sits at the far end of the int32 range back to zero', () => {
    const drawing = normalizeStream(decodeW2d(ascii('(DWF V00.42)(Line 2147483000 10 2147483100 20)'), 'f.dwf', options));
    expect(drawing.sheets[0].contentShift).toEqual([-2147483000, 0]);
    expect(drawing.sheets[0].entities.at(0)?.geometry).toEqual({ kind: 'line', points: [{ x: 0, y: 10 }, { x: 100, y: 20 }] });
  });
});

describe('inspectPackage', () => {
  async function packageOf(files: Record<string, string>): Promise<Buffer> {
    const zip = new JSZip();
    for (const [name, content] of Object.entries(files)) zip.file(name, content);
    return Buffer.concat([Buffer.from('(DWF V06.00)'), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })]);
  }
  const manifest = `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections><dwf:Section type="com.autodesk.dwf.ePlot" name="s1" title="First"><dwf:Toc>
    <dwf:Resource role="descriptor" mime="text/xml" href="s1\\descriptor.xml"/><dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="s1\\main.w2d"/>
    </dwf:Toc></dwf:Section></dwf:Sections></dwf:Manifest>`;
  const descriptor = `<ePlot:Page xmlns:ePlot="DWF-ePlot:1.2" version="1.2" plotOrder="1" name="Sheet A"><ePlot:Paper show="true" units="mm" width="297" height="210" clip="0 0 297 210"/>
    <ePlot:Resources><ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="s1\\main.w2d" transform="1 0 0 0 0 1 0 0 0 0 1 0 5 6 0 1"/></ePlot:Resources></ePlot:Page>`;

  it('reads the manifest, the descriptor and the W2D stream with the page transform', async () => {
    const data = await packageOf({
      'manifest.xml': manifest,
      's1\\descriptor.xml': descriptor,
      's1\\main.w2d': '(W2D V06.00)(Line 0 0 10 10)',
    });
    expect((await detectFormat(data, options)).kind).toBe('dwf_package');
    const pkg = await inspectPackage(data, options);
    const section = pkg.manifest.sections[0];
    expect(section.page?.name).toBe('Sheet A');
    expect(section.page?.paper).toMatchObject({ units: 'mm', width: 297, height: 210 });
    expect(section.w2dStreams[0].entities).toHaveLength(1);
    expect(section.w2dStreams[0].transform?.[12]).toBe(5);
  });

  it('decodes only the first maxSheets sheets in plot order and leaves the others with their descriptor', async () => {
    const section = (name: string, order: number): string =>
      `<dwf:Section type="com.autodesk.dwf.ePlot" name="${name}"><dwf:Toc><dwf:Resource role="descriptor" mime="text/xml" href="${name}/descriptor.xml"/><dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="${name}/main.w2d"/></dwf:Toc></dwf:Section>`;
    const page = (name: string, order: number): string =>
      `<ePlot:Page xmlns:ePlot="DWF-ePlot:1.2" version="1.2" plotOrder="${order}" name="${name}"><ePlot:Resources><ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="${name}/main.w2d"/></ePlot:Resources></ePlot:Page>`;
    const data = await packageOf({
      'manifest.xml': `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${section('late', 2)}${section('early', 1)}</dwf:Sections></dwf:Manifest>`,
      'late/descriptor.xml': page('late', 2),
      'late/main.w2d': '(W2D V06.00)(Line 0 0 1 1)(Line 0 0 2 2)',
      'early/descriptor.xml': page('early', 1),
      'early/main.w2d': '(W2D V06.00)(Line 0 0 3 3)',
    });
    const all = await inspectPackage(data, options);
    expect(all.manifest.sections.map((entry) => entry.w2dStreams[0].entities.length)).toEqual([2, 1]);
    const first = await inspectPackage(data, options, 1);
    expect(first.manifest.sections.map((entry) => [entry.name, entry.page?.name, entry.w2dStreams.map((stream) => stream.entities.length)])).toEqual([
      ['late', 'late', []],
      ['early', 'early', [1]],
    ]);
  });

  it('refuses a missing resource, a doctype and a name that leaves the package', async () => {
    await expect(inspectPackage(await packageOf({ 'manifest.xml': manifest, 's1\\descriptor.xml': descriptor }), options)).rejects.toThrow(/is not present in the package/);
    await expect(inspectPackage(await packageOf({ 'manifest.xml': `<!DOCTYPE x [<!ENTITY a "b">]>${manifest}` }), options)).rejects.toThrow(/DOCTYPE/);
    const escaping = manifest.replace('s1\\descriptor.xml', '..\\descriptor.xml');
    await expect(inspectPackage(await packageOf({ 'manifest.xml': escaping }), options)).rejects.toThrow(/parent traversal/);
  });

  it('refuses a package whose entries expand past the limits', async () => {
    const data = await packageOf({ 'manifest.xml': manifest, 's1\\descriptor.xml': descriptor, 's1\\main.w2d': '(W2D V06.00)' + '(Line 0 0 1 1)'.repeat(2000) });
    await expect(inspectPackage(data, { ...options, maxEntrySize: 100 })).rejects.toThrow(/exceeding configured limit 100/);
    await expect(inspectPackage(data, { ...options, maxCompressionRatio: 2 })).rejects.toThrow(/compression ratio/);
  });

  it('streams allLayouts DWF packages one sheet at a time in plot order and fails closed on a hostile later sheet', async () => {
    const section = (name: string): string =>
      `<dwf:Section type="com.autodesk.dwf.ePlot" name="${name}"><dwf:Toc><dwf:Resource role="descriptor" mime="text/xml" href="${name}/descriptor.xml"/><dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="${name}/main.w2d"/></dwf:Toc></dwf:Section>`;
    const page = (name: string, order: number, dir: string): string =>
      `<ePlot:Page xmlns:ePlot="DWF-ePlot:1.2" version="1.2" plotOrder="${order}" name="${name}"><ePlot:Resources><ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="${dir}/main.w2d"/></ePlot:Resources></ePlot:Page>`;
    const data = await packageOf({
      'manifest.xml': `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${section('s2')}${section('s1')}${section('s3')}</dwf:Sections></dwf:Manifest>`,
      's2/descriptor.xml': page('Second', 2, 's2'),
      's2/main.w2d': '(W2D V06.00)(Line 0 0 2 2)',
      's1/descriptor.xml': page('First', 1, 's1'),
      's1/main.w2d': '(W2D V06.00)(Line 0 0 1 1)',
      's3/descriptor.xml': page('Third', 3, 's3'),
      's3/main.w2d': '(W2D V06.00)(Line 0 0 3 3)',
    });
    const origReadEntry = PackageArchive.prototype.readEntry;
    const streamSpy = vi.spyOn(PackageArchive.prototype, 'readEntry');
    const events: string[] = [];
    streamSpy.mockImplementation(async function (this: PackageArchive, entry: string, maxBytes: number) {
      events.push(`read:${entry}`);
      return origReadEntry.call(this, entry, maxBytes);
    });
    try {
      const opened = await openDwfDocumentStream(data, 'multi.dwf');
      expect(events).toEqual(['manifest.xml', 's2/descriptor.xml', 's1/descriptor.xml', 's3/descriptor.xml'].map((name) => `read:${name}`));
      const yielded: string[] = [];
      for await (const sheet of opened.sheets) {
        events.push(`yield:${sheet.name}`);
        yielded.push(sheet.name);
      }
      expect(yielded).toEqual(['First', 'Second', 'Third']);
      expect(events.slice(4)).toEqual([
        'read:s1/main.w2d',
        'yield:First',
        'read:s2/main.w2d',
        'yield:Second',
        'read:s3/main.w2d',
        'yield:Third',
      ]);
    } finally {
      streamSpy.mockRestore();
    }

    const zipBombSecond = new JSZip();
    zipBombSecond.file('manifest.xml', `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${section('good')}${section('bomb')}</dwf:Sections></dwf:Manifest>`);
    zipBombSecond.file('good/descriptor.xml', page('Good', 1, 'good'));
    zipBombSecond.file('good/main.w2d', '(W2D V06.00)(Line 0 0 1 1)');
    zipBombSecond.file('bomb/descriptor.xml', page('Bomb', 2, 'bomb'));
    zipBombSecond.file('bomb/main.w2d', Buffer.alloc(40 * 1024 * 1024));
    const bombBuf = Buffer.concat([Buffer.from('(DWF V06.00)'), await zipBombSecond.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } })]);
    await expect(openDwfDocumentStream(bombBuf, 'bomb2.dwf')).rejects.toBeInstanceOf(DecompressionLimitError);

    const w2dBombSecond = new JSZip();
    w2dBombSecond.file('manifest.xml', `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${section('good')}${section('bomb')}</dwf:Sections></dwf:Manifest>`);
    w2dBombSecond.file('good/descriptor.xml', page('Good', 1, 'good'));
    w2dBombSecond.file('good/main.w2d', '(W2D V06.00)(Line 0 0 1 1)');
    w2dBombSecond.file('bomb/descriptor.xml', page('Bomb', 2, 'bomb'));
    w2dBombSecond.file('bomb/main.w2d', `(W2D V06.00)(Polyline 5000000 ${'0 0 '.repeat(20)})`);
    const w2dBombBuf = Buffer.concat([Buffer.from('(DWF V06.00)'), await w2dBombSecond.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })]);
    const w2dStream = await openDwfDocumentStream(w2dBombBuf, 'w2d-bomb2.dwf');
    const iterator = w2dStream.sheets[Symbol.asyncIterator]();
    const firstResult = await iterator.next();
    expect(firstResult.done).toBe(false);
    expect(firstResult.value.name).toBe('Good');
    await expect(iterator.next()).rejects.toBeInstanceOf(CadExpansionLimitError);
  });

  it('validates and streams large deflate entries past the 16 MiB threshold identically to whole-archive reads and refuses truncated large streams', async () => {
    const zip = new JSZip();
    const payload = Buffer.alloc(16 * 1024 * 1024 + 65_536);
    for (let i = 0; i < payload.length; i += 17) payload[i] = (i * 31) & 0xff;
    zip.file('large.bin', payload);
    const archiveBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
    const bounds: ArchiveExtractionLimits = {
      MAX_FILES: 100,
      MAX_UNCOMPRESSED_SIZE: 64 * 1024 * 1024,
      MAX_RATIO: 1000,
    };
    const directory = readZipDirectory(archiveBytes, bounds);
    const validated = validateZipArchive(archiveBytes, directory, { limits: bounds });
    const entry = await readValidatedZipEntry(archiveBytes, directory, validated, 0, bounds);
    const full = await readZipEntries(archiveBytes, directory, { limits: bounds });
    expect(entry.buffer.length).toBe(payload.length);
    expect(entry.buffer.equals(payload)).toBe(true);
    expect(full[0].buffer.equals(payload)).toBe(true);

    // Corrupt a byte inside the compressed stream of the >16 MiB entry so inflateLargeDeflate fails closed.
    const corrupted = Buffer.from(archiveBytes);
    corrupted[validated.ranges[0].start + 12] ^= 0xff;
    const corruptedDir = readZipDirectory(corrupted, bounds);
    const corruptedVal = validateZipArchive(corrupted, corruptedDir, { limits: bounds });
    await expect(readValidatedZipEntry(corrupted, corruptedDir, corruptedVal, 0, bounds)).rejects.toThrow(/Invalid ZIP archive/);

    // Understate declared uncompressedSize (still > 16 MiB) in both local and central headers so inflateLargeDeflate refuses over-expansion.
    const overExpanded = Buffer.from(archiveBytes);
    const shrunkSize = payload.length - 4096;
    const cdOffset = overExpanded.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdOffset).toBeGreaterThan(0);
    overExpanded.writeUInt32LE(shrunkSize, directory.entries[0].localOffset + 22);
    overExpanded.writeUInt32LE(shrunkSize, cdOffset + 24);
    const shrunkDir = readZipDirectory(overExpanded, bounds);
    const shrunkVal = validateZipArchive(overExpanded, shrunkDir, { limits: bounds });
    await expect(readValidatedZipEntry(overExpanded, shrunkDir, shrunkVal, 0, bounds)).rejects.toThrow(/decodes to more than/);
  });

  it('refuses a DWF package with an encrypted non-first entry as UnprocessableCadInputError (422)', async () => {
    const section = (name: string): string =>
      `<dwf:Section type="com.autodesk.dwf.ePlot" name="${name}"><dwf:Toc><dwf:Resource role="descriptor" mime="text/xml" href="${name}/descriptor.xml"/><dwf:Resource role="2d streaming graphics" mime="application/x-w2d" href="${name}/main.w2d"/></dwf:Toc></dwf:Section>`;
    const page = (name: string, order: number, dir: string): string =>
      `<ePlot:Page xmlns:ePlot="DWF-ePlot:1.2" version="1.2" plotOrder="${order}" name="${name}"><ePlot:Resources><ePlot:GraphicResource role="2d streaming graphics" mime="application/x-w2d" href="${dir}/main.w2d"/></ePlot:Resources></ePlot:Page>`;
    const data = await packageOf({
      'manifest.xml': `<dwf:Manifest xmlns:dwf="DWF-Manifest:6.0" version="6.0"><dwf:Sections>${section('s1')}${section('s2')}</dwf:Sections></dwf:Manifest>`,
      's1/descriptor.xml': page('First', 1, 's1'),
      's1/main.w2d': '(W2D V06.00)(Line 0 0 1 1)',
      's2/descriptor.xml': page('Second', 2, 's2'),
      's2/main.w2d': '(W2D V06.00)(Line 0 0 2 2)',
    });
    const patched = Buffer.from(data);
    const dir = readZipDirectory(patched, { MAX_FILES: 100 });
    const targetIdx = dir.entries.findIndex((entry) => entry.name === 's2/main.w2d');
    expect(targetIdx).toBeGreaterThan(0);
    const localOffset = dir.entries[targetIdx].localOffset;
    patched.writeUInt16LE(patched.readUInt16LE(localOffset + 6) | 0x0001, localOffset + 6);
    const eocdOffset = patched.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdSize = patched.readUInt32LE(eocdOffset + 12);
    let cursor = eocdOffset - cdSize;
    for (let i = 0; i < targetIdx; i += 1) {
      cursor += 46 + patched.readUInt16LE(cursor + 28) + patched.readUInt16LE(cursor + 30) + patched.readUInt16LE(cursor + 32);
    }
    patched.writeUInt16LE(patched.readUInt16LE(cursor + 8) | 0x0001, cursor + 8);
    let caught: unknown;
    try {
      await openDwfDocumentStream(patched, 'enc-second.dwf');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UnprocessableCadInputError);
    expect((caught as Error).name).toBe('UnprocessableCadInputError');
    expect((caught as Error).message).toMatch(/encrypted ZIP entry "s2\/main\.w2d" is not supported/);
  });
});

async function buildDwfx(pageXml: string, extraFiles: Record<string, Buffer | string> = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/><Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/><Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="xml" ContentType="application/vnd.ms-package.xps-resourcedictionary+xml"/></Types>'
  );
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.microsoft.com/xps/2005/06/fixedrepresentation" Target="/FixedDocSeq.fdseq" Id="R1"/></Relationships>');
  zip.file('FixedDocSeq.fdseq', '<FixedDocumentSequence xmlns="http://schemas.microsoft.com/xps/2005/06"><DocumentReference Source="/Documents/1/FixedDocument.fdoc"/></FixedDocumentSequence>');
  zip.file('Documents/1/FixedDocument.fdoc', '<FixedDocument xmlns="http://schemas.microsoft.com/xps/2005/06"><PageContent Source="Pages/1.fpage"/></FixedDocument>');
  zip.file('Documents/1/Pages/1.fpage', pageXml);
  for (const [name, content] of Object.entries(extraFiles)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('DWFx gradients and visual brushes', () => {
  it('parses LinearGradientBrush, RadialGradientBrush, static ResourceDictionary visuals and nested VisualBrush without unsupported_xps_brush', async () => {
    const pageXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" xmlns:x="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100" xml:lang="en-US">
      <FixedPage.Resources>
        <ResourceDictionary>
          <LinearGradientBrush x:Key="linRes" StartPoint="0,0" EndPoint="1,1" MappingMode="RelativeToBoundingBox" SpreadMethod="Reflect">
            <LinearGradientBrush.GradientStops>
              <GradientStop Color="#ffff0000" Offset="0"/>
              <GradientStop Color="#ff0000ff" Offset="1"/>
            </LinearGradientBrush.GradientStops>
          </LinearGradientBrush>
          <Canvas x:Key="tileCanvas">
            <Path Data="M 0,0 L 10,0 L 10,10 L 0,10 Z" Fill="#ff00aa00"/>
          </Canvas>
          <VisualBrush x:Key="visRes" Visual="{StaticResource tileCanvas}" Viewbox="0,0,10,10" Viewport="0,0,20,20" TileMode="FlipX"/>
        </ResourceDictionary>
      </FixedPage.Resources>
      <Path Data="M 0,0 L 40,0 L 40,40 L 0,40 Z" Fill="{StaticResource linRes}"/>
      <Path Data="M 50,0 L 90,0 L 90,40 L 50,40 Z">
        <Path.Fill>
          <RadialGradientBrush Center="70,20" GradientOrigin="65,15" RadiusX="20" RadiusY="10" SpreadMethod="Repeat">
            <RadialGradientBrush.GradientStops>
              <GradientStop Color="#ffffff00" Offset="0"/>
              <GradientStop Color="#ff000000" Offset="1"/>
            </RadialGradientBrush.GradientStops>
          </RadialGradientBrush>
        </Path.Fill>
      </Path>
      <Path Data="M 0,50 L 90,50 L 90,90 L 0,90 Z" Fill="{StaticResource visRes}"/>
    </FixedPage>`;
    const dwfx = await buildDwfx(pageXml);
    const pkg = await inspectDwfx(dwfx, options);
    const entities = pkg.documents[0].pages[0].entities;
    expect(entities.map((entity) => entity.style.fill?.kind)).toEqual(['linear_gradient', 'radial_gradient', 'visual']);
    expect(pkg.diagnostics.filter((diag) => diag.code === 'unsupported_xps_brush')).toEqual([]);
  });

  it('refuses cyclic VisualBrush references, excessive VisualBrush nesting depth and stop-less gradients', async () => {
    const cyclicXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" xmlns:x="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100">
      <FixedPage.Resources>
        <ResourceDictionary>
          <Canvas x:Key="loop">
            <Path Data="M 0,0 L 10,0 L 10,10 Z">
              <Path.Fill><VisualBrush Visual="{StaticResource loop}" Viewbox="0,0,10,10" Viewport="0,0,10,10"/></Path.Fill>
            </Path>
          </Canvas>
        </ResourceDictionary>
      </FixedPage.Resources>
      <Path Data="M 0,0 L 10,0 L 10,10 Z"/>
    </FixedPage>`;
    await expect(inspectDwfx(await buildDwfx(cyclicXml), options)).rejects.toThrow(/cyclic VisualBrush/);

    let inner = '<Canvas><Path Data="M 0,0 L 1,1" Fill="#ff000000"/></Canvas>';
    for (let depth = 0; depth < 9; depth += 1) {
      inner = `<Canvas><Path Data="M 0,0 L 10,0 L 10,10 Z"><Path.Fill><VisualBrush Viewbox="0,0,10,10" Viewport="0,0,10,10"><VisualBrush.Visual>${inner}</VisualBrush.Visual></VisualBrush></Path.Fill></Path></Canvas>`;
    }
    const deepXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100"><Path Data="M 0,0 L 10,0 L 10,10 Z"><Path.Fill><VisualBrush Viewbox="0,0,10,10" Viewport="0,0,10,10"><VisualBrush.Visual>${inner}</VisualBrush.Visual></VisualBrush></Path.Fill></Path></FixedPage>`;
    await expect(inspectDwfx(await buildDwfx(deepXml), options)).rejects.toBeInstanceOf(DwfError);

    const noStopXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100"><Path Data="M 0,0 L 10,0 L 10,10 Z"><Path.Fill><LinearGradientBrush StartPoint="0,0" EndPoint="10,10"/></Path.Fill></Path></FixedPage>`;
    await expect(inspectDwfx(await buildDwfx(noStopXml), options)).rejects.toThrow(/requires at least one GradientStop/);

    // Repeated StaticResource VisualBrush instantiation must charge shared visual and path-segment budgets against amplification.
    const paths = Array.from({ length: 10 }, () => '<Path Data="M 0,0 L 10,0 L 10,10 Z" Fill="#ff000000"/>').join('');
    const repeatedXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" xmlns:x="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100">
      <FixedPage.Resources>
        <ResourceDictionary>
          <Canvas x:Key="tenPaths">${paths}</Canvas>
          <VisualBrush x:Key="vb10" Visual="{StaticResource tenPaths}" Viewbox="0,0,10,10" Viewport="0,0,10,10"/>
        </ResourceDictionary>
      </FixedPage.Resources>
      <Path Data="M 0,0 L 10,0 L 10,10 Z" Fill="{StaticResource vb10}"/>
      <Path Data="M 10,0 L 20,0 L 20,10 Z" Fill="{StaticResource vb10}"/>
      <Path Data="M 20,0 L 30,0 L 30,10 Z" Fill="{StaticResource vb10}"/>
    </FixedPage>`;
    await expect(inspectDwfx(await buildDwfx(repeatedXml), { ...options, maxXpsVisuals: 35 })).rejects.toThrow(/more than 35 visual/);
  });

  it('degrades ContextColor gradient stops to unsupported_xps_brush warning without crashing', async () => {
    const contextColorXml = `<FixedPage xmlns="http://schemas.microsoft.com/xps/2005/06" Width="100" Height="100"><Path Data="M 0,0 L 10,0 L 10,10 Z"><Path.Fill><LinearGradientBrush StartPoint="0,0" EndPoint="10,10"><LinearGradientBrush.GradientStops><GradientStop Color="ContextColor /Profile.icc 0,0,0,1" Offset="0"/><GradientStop Color="#ff000000" Offset="1"/></LinearGradientBrush.GradientStops></LinearGradientBrush></Path.Fill></Path></FixedPage>`;
    const pkg = await inspectDwfx(await buildDwfx(contextColorXml), options);
    expect(pkg.documents[0].pages[0].entities[0].style.fill).toEqual({ kind: 'unsupported', brushType: 'LinearGradientBrush.ContextColor' });
    expect(pkg.diagnostics.some((diag) => diag.code === 'unsupported_xps_brush')).toBe(true);
  });
});
