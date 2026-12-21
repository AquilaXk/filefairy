import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { inspectArchive } from '../src/lib/conversions/archive';
import { findMagick } from '../src/lib/conversions/image-magick-cli';
import { FORMAT_NAME_ALIASES } from '../src/lib/format-aliases';
import { FORMAT_REGISTRY, isFormatCompatibleWithMagicBytes } from '../src/lib/registry';
import { isOracleToolAvailable, type ExternalOracleTool } from './helpers/differential-oracle';
import { decodeRgba, maxSampleDifference } from './helpers/image-pixels';
import { requireRealworldSample } from './helpers/realworld-sample';
import { skipUnless } from './helpers/strict-skip';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

runWithoutFileConfinement();

/**
 * Another extension of a format is that format: a file under the alias name has the bytes of the canonical format, so it
 * must convert to what the canonical file converts to, and the signature check must judge the bytes as it does under the
 * canonical name. The inputs are real files of the canonical format from the real-world corpus (never produced by this
 * code), read under the alias; the expectation is the output the same file gives under its own name.
 */

/** Aliases of this change: registry id, the format it stands for, the real file, and the targets compared. */
interface AliasCase {
  alias: string;
  canonical: string;
  /** An id of the real-world corpus, or the path of a committed file under tests/fixtures. */
  sample: string;
  targets: readonly string[];
  tools: readonly ExternalOracleTool[];
  needsMagick?: boolean;
  /** Set where the decoder of the canonical format itself does not repeat bit for bit: the largest sample difference accepted. */
  sampleTolerance?: number;
}

const FIXTURE_PREFIX = 'fixtures/';

async function sampleBytes(ctx: { skip: () => never }, sample: string): Promise<Buffer> {
  if (sample.startsWith(FIXTURE_PREFIX)) return fs.readFileSync(path.join(__dirname, sample));
  return (await requireRealworldSample(ctx, sample)).bytes;
}

const IMAGE_TARGETS = ['png', 'webp', 'tiff', 'gif', 'bmp'] as const;
const MARKDOWN_TARGETS = ['html', 'txt', 'pdf', 'docx', 'epub', 'odt', 'rtf', 'md', 'jpg'] as const;
const ARCHIVE_TARGETS = ['zip', 'tar', '7z', 'tar.gz', 'tar.bz2'] as const;
/** Two runs of the HEIF decoder on one file differ by up to this many levels in a sample (measured: 2 of 255). */
const HEIF_DECODE_TOLERANCE = 4;

const CASES: readonly AliasCase[] = [
  { alias: 'jif', canonical: 'jpg', sample: 'govdocs1-000969.jpg', targets: [...IMAGE_TARGETS, 'jpg', 'pdf'], tools: [] },
  { alias: 'hif', canonical: 'heif', sample: 'libheif-rainbow-451x461.heic', targets: ['png', 'jpg', 'webp'], tools: [], needsMagick: true, sampleTolerance: HEIF_DECODE_TOLERANCE },
  { alias: 'icb', canonical: 'tga', sample: 'vips-targa.tga', targets: ['png', 'jpg'], tools: [], needsMagick: true },
  { alias: 'vda', canonical: 'tga', sample: 'vips-targa.tga', targets: ['png', 'jpg'], tools: [], needsMagick: true },
  { alias: 'vst', canonical: 'tga', sample: 'pil-rgb32rle.tga', targets: ['png', 'jpg'], tools: [], needsMagick: true },
  { alias: 'qt', canonical: 'mov', sample: 'opf-apple-prores-422-proxy.mov', targets: ['mp4', 'gif', 'avi'], tools: ['ffmpeg'] },
  { alias: 'mpe', canonical: 'mpg', sample: 'fate-t.mpg', targets: ['mp4', 'mp3', 'avi'], tools: ['ffmpeg'] },
  { alias: 'wave', canonical: 'wav', sample: 'fixtures/golden/media/golden-audio.wav', targets: ['wav', 'mp3', 'flac', 'aac'], tools: ['ffmpeg'] },
  { alias: 'markdown', canonical: 'md', sample: 'cc-readme.md', targets: MARKDOWN_TARGETS, tools: [] },
  { alias: 'markdown', canonical: 'md', sample: 'cc-readme.md', targets: ['rst', 'tex'], tools: ['pandoc'] },
  { alias: 'lzh', canonical: 'lha', sample: 'lhasa-lha213-lh5.lha', targets: ARCHIVE_TARGETS, tools: ['7z'] },
  { alias: 'taz', canonical: 'tar.z', sample: 'ark-simplearchive.tar.z', targets: ARCHIVE_TARGETS, tools: ['7z'] },
  { alias: 'tlz', canonical: 'lzma', sample: 'fixtures/archive-sources/long.txt.lzma', targets: ARCHIVE_TARGETS, tools: ['7z'] },
  { alias: 'tzst', canonical: 'tar.zst', sample: 'arch-sed-4.9-3-x86_64.pkg.tar.zst', targets: ARCHIVE_TARGETS, tools: [] },
];

const ENGINE_TIMEOUT_MS = 180_000;
const needsMagick = skipUnless('ImageMagick (magick or convert)', findMagick() !== null);

function toolsMissing(tools: readonly ExternalOracleTool[]): boolean {
  const missing = tools.filter((tool) => !isOracleToolAvailable(tool));
  return skipUnless(missing.join(', '), missing.length === 0);
}

/**
 * The bytes of an output that two conversions of one input must share. A PDF carries a random document id and the wall-clock time it was written, an EPUB a random
 * book id (a UUID in its package and navigation files) and a `dcterms:modified` timestamp, DOCX/ODT/RTF carry wall-clock creation timestamps, and a ZIP, including
 * the page-image bundle of a multi-page jpg or png target, the wall-clock time of its headers; those, and nothing else, are masked.
 */
async function comparable(target: string, output: Buffer): Promise<string> {
  if (target === 'pdf') {
    return output
      .toString('latin1')
      .replace(/\/ID \[<[0-9a-f]+> <[0-9a-f]+>\]/, '/ID [<masked> <masked>]')
      .replace(/\(D:\d{14}[^)]*\)/g, '(D:masked)');
  }
  if (target === 'rtf') {
    return output
      .toString('latin1')
      .replace(/\\(creatim|revtim)\\yr\d+\\mo\d+\\dy\d+\\hr\d+\\min\d+(?:\\sec\d+)?/g, '\\$1\\masked');
  }
  if (target === '7z') {
    const body = await inspectArchive(output, { filename: 'sample.7z' });
    return body.entries.map((entry) => `${entry.name}:${entry.uncompressedSize}:${entry.crc32 ?? ''}`).sort().join('\n');
  }
  if (target === 'tar.gz' || target === 'tgz' || target === 'gz') {
    // A gzip header carries the wall-clock time it was written; compare the payload.
    const { gunzipSync } = await import('node:zlib');
    return gunzipSync(output).toString('base64');
  }
  const pageImageBundle = (target === 'jpg' || target === 'jpeg' || target === 'png') && output.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const zipContainer = target === 'epub' || target === 'zip' || target === 'docx' || target === 'odt' || pageImageBundle;
  if (!zipContainer) return output.toString('base64');
  const zip = await JSZip.loadAsync(output);
  const entries = await Promise.all(
    Object.keys(zip.files).sort().map(async (name) => {
      let body = Buffer.from(await zip.files[name].async('uint8array'))
        .toString('latin1')
        .replace(/urn:uuid:[0-9a-f-]{36}/g, 'urn:uuid:masked');
      if (target === 'epub' && name.endsWith('.opf')) {
        body = body.replace(/<meta property="dcterms:modified">[^<]+<\/meta>/g, '<meta property="dcterms:modified">masked</meta>');
      } else if (target === 'docx' && name === 'docProps/core.xml') {
        body = body.replace(/<dcterms:(created|modified)([^>]*)>[^<]+<\/dcterms:\1>/g, '<dcterms:$1$2>masked</dcterms:$1>');
      } else if (target === 'odt' && name === 'meta.xml') {
        body = body.replace(/<(meta:creation-date|dc:date)>[^<]+<\/\1>/g, '<$1>masked</$1>');
      }
      return `${name}\n${body}`;
    })
  );
  return entries.join('\n--\n');
}

describe('the registry entry of an alias', () => {
  it.each(CASES.map((c) => [c.alias, c.canonical] as const))('%s is the registry format of %s under another name', (alias, canonical) => {
    const own = FORMAT_REGISTRY[alias];
    const of = FORMAT_REGISTRY[canonical];
    expect(own, `${alias} is registered`).toBeDefined();
    expect(FORMAT_NAME_ALIASES[alias]).toBe(canonical);
    expect(own.extension).toBe(alias);
    expect(own.category).toBe(of.category);
    expect(own.mimeType).toBe(of.mimeType);
    // An alias offers what its format offers, and its format itself; never a target the format lacks.
    const offered = new Set([...of.targetFormats, canonical]);
    expect(own.targetFormats.filter((target) => !offered.has(target))).toEqual([]);
    expect(own.targetFormats).not.toContain(alias);
  });
});

/** Bytes that open each family of file, and bytes that are no file of any family. */
const PROBES: ReadonlyArray<readonly [name: string, bytes: Buffer]> = [
  ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])],
  ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])],
  ['GIF', Buffer.from('GIF89a\u0001\u0000\u0001\u0000', 'latin1')],
  ['WAVE', Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt ', 'latin1')])],
  ['WebP', Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 ', 'latin1')])],
  ['QuickTime', Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'latin1'), Buffer.alloc(4), Buffer.from('qt  ', 'latin1')])],
  ['HEIC', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(4), Buffer.from('mif1heic', 'latin1')])],
  ['M4A', Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(4), Buffer.from('M4A ', 'latin1')])],
  ['Matroska', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])],
  ['MPEG program stream', Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x89, 0xc3, 0xf8])],
  ['ZIP', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00])],
  ['7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04])],
  ['gzip', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03])],
  ['bzip2', Buffer.from('BZh91AY&SY', 'latin1')],
  ['Zstandard', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x00, 0x00])],
  ['compress', Buffer.from([0x1f, 0x9d, 0x90, 0x00, 0x00, 0x00])],
  ['LHA', Buffer.concat([Buffer.from([0x20, 0x00]), Buffer.from('-lh5-', 'latin1'), Buffer.alloc(8)])],
  ['PDF', Buffer.from('%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n', 'latin1')],
  ['plain text', Buffer.from('# Heading\n\nPlain text, no signature.\n', 'utf8')],
  ['binary noise', Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e])],
];

describe('the signature check of an alias', () => {
  it.each(CASES.map((c) => [c.alias, c.canonical] as const))('%s accepts and refuses the same bytes as %s', (alias, canonical) => {
    const differing = PROBES.filter(([, bytes]) => isFormatCompatibleWithMagicBytes(bytes, alias) !== isFormatCompatibleWithMagicBytes(bytes, canonical)).map(([name]) => name);
    expect(differing).toEqual([]);
  });

  it.each([
    ['jif', 'PNG'],
    ['jif', 'QuickTime'],
    ['hif', 'JPEG'],
    ['wave', 'JPEG'],
    ['wave', 'QuickTime'],
    ['tzst', 'gzip'],
    ['tzst', 'plain text'],
    ['qt', 'WAVE'],
    ['lzh', 'PNG'],
    ['taz', 'JPEG'],
    ['tlz', 'PNG'],
    ['markdown', 'PNG'],
  ])('refuses %s bytes of another family: %s', (alias, probe) => {
    const bytes = PROBES.find(([name]) => name === probe)?.[1];
    expect(bytes).toBeDefined();
    expect(isFormatCompatibleWithMagicBytes(bytes as Buffer, alias)).toBe(false);
  });

  it.each([
    ['jif', 'JPEG'],
    ['hif', 'HEIC'],
    ['wave', 'WAVE'],
    ['qt', 'QuickTime'],
    ['tzst', 'Zstandard'],
    ['taz', 'compress'],
    ['lzh', 'LHA'],
    ['markdown', 'plain text'],
  ])('accepts the signature of its own format: %s holds %s', (alias, probe) => {
    const bytes = PROBES.find(([name]) => name === probe)?.[1];
    expect(isFormatCompatibleWithMagicBytes(bytes as Buffer, alias)).toBe(true);
  });
});

describe('a real file read under the name of an alias converts as it does under its own name', () => {
  describe.each(CASES)('$alias is $canonical', ({ alias, canonical, sample, targets, tools, needsMagick: usesMagick, sampleTolerance }) => {
    // skip-ok: toolsMissing and needsMagick are built with skipUnless, so strict mode throws instead of skipping
    const skipped = toolsMissing(tools) || (usesMagick === true && needsMagick);

    it.skipIf(skipped).for([...targets])('to %s gives the output of the canonical name', { timeout: ENGINE_TIMEOUT_MS }, async (target, ctx) => {
      const bytes = await sampleBytes(ctx, sample);
      const asAlias = await dispatchConversion(bytes, alias, target, {}, `sample.${alias}`);
      const asCanonical = await dispatchConversion(bytes, canonical, target, {}, `sample.${alias}`);
      expect(asAlias.mimeType).toBe(asCanonical.mimeType);
      expect(asAlias.filename).toBe(asCanonical.filename);
      expect(asAlias.buffer.length).toBeGreaterThan(0);
      if (sampleTolerance !== undefined) {
        expect(maxSampleDifference(await decodeRgba(asAlias.buffer), await decodeRgba(asCanonical.buffer))).toBeLessThanOrEqual(sampleTolerance);
        return;
      }
      expect(await comparable(target, asAlias.buffer)).toBe(await comparable(target, asCanonical.buffer));
    });
  });

  // skip-ok: toolsMissing is built with skipUnless, so strict mode throws instead of skipping
  it.skipIf(toolsMissing(['7z']))(
    'writes deterministic Unix epoch mtime into TAR headers when unwrapping timestamp-less LZMA streams',
    { timeout: ENGINE_TIMEOUT_MS },
    async () => {
      const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/archive-sources/long.txt.lzma'));
      const asAlias = await dispatchConversion(bytes, 'tlz', 'tar', {}, 'sample.tlz');
      const asCanonical = await dispatchConversion(bytes, 'lzma', 'tar', {}, 'sample.tlz');
      expect(asAlias.buffer.subarray(136, 148).toString('ascii')).toBe('00000000000\0');
      expect(asCanonical.buffer.subarray(136, 148).toString('ascii')).toBe('00000000000\0');
      expect(asAlias.buffer.equals(asCanonical.buffer)).toBe(true);
    }
  );

  // skip-ok: toolsMissing is built with skipUnless, so strict mode throws instead of skipping
  it.skipIf(toolsMissing(['7z']))(
    'normalizes RFC 1952 MTIME=0 gzip streams to Unix epoch mtime while preserving non-zero gzip timestamps',
    { timeout: ENGINE_TIMEOUT_MS },
    async () => {
      const { gzipSync } = await import('node:zlib');
      const payload = Buffer.from('gzip mtime determinism probe\n'.repeat(64));
      const noMtimeGz = gzipSync(payload);
      expect(noMtimeGz.readUInt32LE(4)).toBe(0);

      // Selecting entries forces the 7-Zip extract-then-pack path (unwrapStreamPayload).
      const noMtimeTar = await dispatchConversion(noMtimeGz, 'gz', 'tar', { entries: ['sample'] }, 'sample.gz');
      expect(noMtimeTar.buffer.subarray(136, 148).toString('ascii')).toBe('00000000000\0');

      const stampedGz = Buffer.from(noMtimeGz);
      const stampedEpoch = 1_700_000_000;
      stampedGz.writeUInt32LE(stampedEpoch, 4);
      const stampedTar = await dispatchConversion(stampedGz, 'gz', 'tar', { entries: ['sample'] }, 'sample.gz');
      expect(stampedTar.buffer.subarray(136, 148).toString('ascii')).toBe(`${stampedEpoch.toString(8).padStart(11, '0')}\0`);
    }
  );
});
