import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Source scan for decompression with no output cap. A one-shot inflate of attacker-controlled data must pass
 * `maxOutputLength` (or go through `inflateBounded`), a JSZip entry must be read through `readZipEntryBytes` or
 * `readZipEntryText`, and a zlib stream decoder may only live in the files that count its output and stop at a cap.
 */

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const ONE_SHOT_INFLATE = /\b(?:inflateSync|inflateRawSync|gunzipSync|unzipSync|brotliDecompressSync|zstdDecompressSync)\s*\(/g;
const JSZIP_ASYNC_READ = /\.async\s*\(/g;
const STREAM_DECODER = /\b(?:createGunzip|createInflate|createInflateRaw|createUnzip|createBrotliDecompress)\s*\(|new\s+DecompressionStream\s*\(/g;
/** Files that decode a stream and stop it at a cap of their own, each covered by a bomb test. */
const STREAM_DECODER_FILES = new Set([
  'lib/conversions/archive.ts', // gunzipStreamingWithLimits: 500 MiB and 100:1
  'lib/conversions/archive-gunzip.ts', // gunzipWithLimits, moved out of archive.ts: the caller's limits and ratio
  'lib/conversions/archive-zip-reader.ts', // inflateLargeDeflate: maxOutputLength and declared-size cap
  'lib/conversions/archive-alz-reader.ts', // inflateDeflateAlz: maxOutputLength and declared-size cap
  'packages/filefairy-archive/src/archive-alz-reader.ts', // inflateDeflateAlz: maxOutputLength and declared-size cap
  'lib/conversions/png-scanlines.ts', // scanRows: stops the decoder after the image's last row
  'lib/conversions/bounded-inflate.ts', // inflateRawSalvage: stream cap and document budget
  'lib/edge/workers/opfs-archive.ts', // createGunzipTarTransformer: maxOutputBytes
]);

/**
 * JSZip reads of a ZIP the engine wrote itself, never of uploaded bytes. `reencodeRenderedPages` opens the page images
 * that Poppler rendered into a ZIP inside its sandbox; their count is capped by PAGE_IMAGE_MAX_PAGES before the first page is drawn and
 * each page by the render's pixel limits. Changing that file would also put every conversion family into the parity gate.
 */
const ENGINE_WRITTEN_ZIP_READS = new Set(['worker/engines.ts']);

export interface Finding {
  file: string;
  line: number;
  rule: string;
  text: string;
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

/** The text of the call whose opening parenthesis is the last character of `head`, up to its matching parenthesis. */
function callText(source: string, openIndex: number): string {
  let depth = 0;
  for (let at = openIndex; at < source.length; at++) {
    if (source[at] === '(') depth++;
    else if (source[at] === ')' && --depth === 0) return source.slice(openIndex, at + 1);
  }
  return source.slice(openIndex);
}

export function scanSource(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, (comment) => ' '.repeat(comment.length));
  for (const match of code.matchAll(ONE_SHOT_INFLATE)) {
    const call = callText(code, match.index + match[0].length - 1);
    if (!call.includes('maxOutputLength')) {
      findings.push({ file, line: lineOf(code, match.index), rule: 'one-shot inflate without maxOutputLength', text: match[0] });
    }
  }
  for (const match of ENGINE_WRITTEN_ZIP_READS.has(file) ? [] : code.matchAll(JSZIP_ASYNC_READ)) {
    findings.push({ file, line: lineOf(code, match.index), rule: 'JSZip .async() read; use readZipEntryBytes or readZipEntryText', text: match[0] });
  }
  if (!STREAM_DECODER_FILES.has(file)) {
    for (const match of code.matchAll(STREAM_DECODER)) {
      findings.push({ file, line: lineOf(code, match.index), rule: 'stream decoder outside the files that cap it', text: match[0] });
    }
  }
  return findings;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') return [];
      return sourceFiles(full);
    }
    return /\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

function packageSourceDirs(): string[] {
  if (!fs.existsSync(PACKAGES_DIR)) return [];
  return fs
    .readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(PACKAGES_DIR, entry.name, 'src')))
    .map((entry) => path.join(PACKAGES_DIR, entry.name, 'src'));
}

describe('no decompression without an output cap in src/ and packages/*/src/', () => {
  it('finds no unbounded inflate, JSZip read or stream decoder', () => {
    const srcFiles = sourceFiles(SRC_DIR).map((full) => ({
      file: path.relative(SRC_DIR, full).split(path.sep).join('/'),
      full,
    }));
    const packageFiles = packageSourceDirs().flatMap((dir) =>
      sourceFiles(dir).map((full) => ({
        file: `packages/${path.basename(path.dirname(dir))}/src/${path.relative(dir, full).split(path.sep).join('/')}`,
        full,
      }))
    );
    const findings = [...srcFiles, ...packageFiles].flatMap(({ file, full }) =>
      scanSource(file, fs.readFileSync(full, 'utf-8'))
    );
    expect(findings).toEqual([]);
  });

  it('lists only files that still read a ZIP the engine wrote', () => {
    const stale = [...ENGINE_WRITTEN_ZIP_READS].filter((file) => fs.readFileSync(path.join(SRC_DIR, file), 'utf-8').search(JSZIP_ASYNC_READ) < 0);
    expect(stale).toEqual([]);
  });

  describe('the scan itself', () => {
    it('flags a one-shot inflate with no cap and passes one with a cap', () => {
      const bad = scanSource('x.ts', "const a = zlib.inflateSync(data);\nconst b = gunzipSync(data, { level: 1 });");
      expect(bad.map((finding) => [finding.line, finding.rule])).toEqual([
        [1, 'one-shot inflate without maxOutputLength'],
        [2, 'one-shot inflate without maxOutputLength'],
      ]);
      expect(scanSource('x.ts', 'const a = zlib.inflateRawSync(data, { maxOutputLength: cap });')).toEqual([]);
    });

    it('flags a JSZip read and a stream decoder in an unlisted file', () => {
      const bad = scanSource('x.ts', "const t = await entry.async('text');\nconst g = zlib.createGunzip();");
      expect(bad.map((finding) => finding.rule)).toEqual([
        'JSZip .async() read; use readZipEntryBytes or readZipEntryText',
        'stream decoder outside the files that cap it',
      ]);
    });

    it('ignores calls that appear only in comments', () => {
      expect(scanSource('x.ts', '// gunzipSync(data)\n/* entry.async("text") */')).toEqual([]);
    });
  });
});
