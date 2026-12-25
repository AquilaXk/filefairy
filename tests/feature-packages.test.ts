import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import esbuild from 'esbuild';
import { afterAll, describe, expect, it } from 'vitest';
import { crc32, crc32Fallback } from '../packages/filefairy-archive/src/crc32';
import { buildStoredRar4 } from './helpers/rar4-stored';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const TSC_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsc');

interface PackageSpec {
  dir: string;
  name: string;
  version: string;
  hasDependencies: boolean;
  requiredFiles: readonly string[];
}

const PACKAGES: readonly PackageSpec[] = [
  {
    dir: 'filefairy-archive',
    name: 'filefairy-archive',
    version: '1.0.1',
    hasDependencies: true,
    requiredFiles: ['package.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'NOTICE', 'dist/index.js', 'dist/index.mjs', 'dist/index.d.ts', 'dist/index.d.mts'],
  },
  {
    dir: 'filefairy-format-signatures',
    name: 'filefairy-format-signatures',
    version: '1.0.1',
    hasDependencies: false,
    requiredFiles: ['package.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.mjs', 'dist/index.d.ts', 'dist/index.d.mts'],
  },
  {
    dir: 'filefairy-subtitles',
    name: 'filefairy-subtitles',
    version: '1.0.1',
    hasDependencies: false,
    requiredFiles: ['package.json', 'CHANGELOG.md', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.mjs', 'dist/index.d.ts', 'dist/index.d.mts'],
  },
  {
    dir: 'filefairy-mcp',
    name: 'filefairy-mcp',
    version: '1.0.0',
    hasDependencies: false,
    requiredFiles: [
      'package.json',
      'CHANGELOG.md',
      'README.md',
      'LICENSE',
      'bin/filefairy-mcp.mjs',
      'dist/index.js',
      'dist/index.mjs',
      'dist/index.d.ts',
      'dist/index.d.mts',
    ],
  },
];

const scratchDirs: string[] = [];

afterAll(() => {
  for (const dir of scratchDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeScratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

async function unpackBuiltPackage(spec: PackageSpec): Promise<{ scratch: string; installedDir: string; packedFiles: string[] }> {
  const scratch = makeScratch(`ff-pkg-${spec.dir}-`);
  const pkgSrcDir = path.join(PACKAGES_DIR, spec.dir);
  const buildEnv = {
    ...process.env,
    PATH: `${path.join(ROOT, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH ?? ''}`,
  };

  await execFileAsync('npm', ['--prefix', pkgSrcDir, 'run', 'build'], { cwd: ROOT, env: buildEnv });

  const { stdout: packOut } = await execFileAsync('npm', ['pack', pkgSrcDir, '--pack-destination', scratch], {
    cwd: ROOT,
    encoding: 'utf8',
    env: buildEnv,
  });
  const tgzName = packOut
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.endsWith('.tgz'));
  if (!tgzName) {
    throw new Error(`npm pack did not report a .tgz filename for ${spec.name}: ${packOut}`);
  }
  const tgzPath = path.join(scratch, tgzName);
  const extractStage = path.join(scratch, 'extracted');
  fs.mkdirSync(extractStage, { recursive: true });
  await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractStage]);

  const installedDir = path.join(scratch, 'node_modules', spec.name);
  fs.mkdirSync(path.dirname(installedDir), { recursive: true });
  fs.renameSync(path.join(extractStage, 'package'), installedDir);

  if (spec.hasDependencies) {
    fs.symlinkSync(path.join(ROOT, 'node_modules', 'iconv-lite'), path.join(scratch, 'node_modules', 'iconv-lite'));
  }
  const typesDir = path.join(scratch, 'node_modules', '@types');
  fs.mkdirSync(typesDir, { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules', '@types', 'node'), path.join(typesDir, 'node'));

  const packedFiles: string[] = [];
  const walk = (base: string, rel = ''): void => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(base, entry.name), nextRel);
      else packedFiles.push(nextRel);
    }
  };
  walk(installedDir);
  packedFiles.sort();

  return { scratch, installedDir, packedFiles };
}

function assertNoLeakedMapsOrLegacyStrings(installedDir: string, packedFiles: string[]): void {
  expect(packedFiles.some((f) => f.endsWith('.map'))).toBe(false);
  expect(packedFiles.some((f) => f.startsWith('src/'))).toBe(false);
  for (const rel of packedFiles) {
    const content = fs.readFileSync(path.join(installedDir, rel), 'utf8');
    expect(content.toLowerCase(), `${rel} must not leak legacy domain strings`).not.toContain('easyconvert');
  }
}

async function runTsc(cwd: string): Promise<void> {
  try {
    await execFileAsync(TSC_BIN, ['-p', 'tsconfig.json'], { cwd, encoding: 'utf8' });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = [e.stdout, e.stderr].filter((s) => typeof s === 'string' && s.trim().length > 0).join('\n');
    throw new Error(output ? `tsc failed in ${cwd}:\n${output}` : e.message ?? String(err));
  }
}

async function typecheckWithoutNodeTypes(scratch: string, pkgName: string, code: string): Promise<void> {
  const isolated = makeScratch(`ff-nonode-${pkgName}-`);
  fs.mkdirSync(path.join(isolated, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(scratch, 'node_modules', pkgName), path.join(isolated, 'node_modules', pkgName));
  fs.writeFileSync(path.join(isolated, 'package.json'), JSON.stringify({ name: 'nonode-consumer', type: 'module' }), 'utf8');
  fs.writeFileSync(
    path.join(isolated, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        lib: ['ES2022'],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ['index.ts'],
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(isolated, 'index.ts'), code, 'utf8');
  await runTsc(isolated);
}

function buildMinimalHfsImage(macRomanNameBytes: Buffer, payload: Buffer): Buffer {
  const blockSize = 512;
  const totalBlocks = 32;
  const firstAllocSector = 4;
  const img = Buffer.alloc((firstAllocSector + totalBlocks) * 512);
  const mdbOff = 1024;
  img.write('BD', mdbOff, 'latin1');
  img.writeUInt16BE(totalBlocks, mdbOff + 18);
  img.writeUInt32BE(blockSize, mdbOff + 20);
  img.writeUInt16BE(firstAllocSector, mdbOff + 28);
  img[mdbOff + 36] = 4;
  img.write('Test', mdbOff + 37, 'latin1');
  img.writeUInt32BE(1024, mdbOff + 130);
  img.writeUInt16BE(0, mdbOff + 134);
  img.writeUInt16BE(2, mdbOff + 136);
  img.writeUInt32BE(1024, mdbOff + 146);
  img.writeUInt16BE(2, mdbOff + 150);
  img.writeUInt16BE(2, mdbOff + 152);

  const writeHeader = (nodeOff: number, firstLeaf: number): void => {
    img.writeInt8(1, nodeOff + 8);
    img.writeUInt16BE(1, nodeOff + 14);
    img.writeUInt32BE(firstLeaf, nodeOff + 16);
    img.writeUInt32BE(firstLeaf, nodeOff + 24);
    img.writeUInt32BE(firstLeaf, nodeOff + 28);
    img.writeUInt16BE(512, nodeOff + 32);
    img.writeUInt32BE(2, nodeOff + 36);
  };
  writeHeader(firstAllocSector * 512, 0);
  const catBase = firstAllocSector * 512 + 2 * 512;
  writeHeader(catBase, 1);

  const makeDirRec = (parentId: number, dirId: number, name: string): Buffer => {
    const nb = Buffer.from(name, 'latin1');
    const keyLen = 6 + nb.length;
    const dataOff = 1 + keyLen + ((1 + keyLen) & 1);
    const rec = Buffer.alloc(dataOff + 70);
    rec[0] = keyLen;
    rec.writeUInt32BE(parentId, 2);
    rec[6] = nb.length;
    nb.copy(rec, 7);
    rec[dataOff] = 1;
    rec.writeUInt32BE(dirId, dataOff + 6);
    return rec;
  };
  const keyLen = 6 + macRomanNameBytes.length;
  const dataOff = 1 + keyLen + ((1 + keyLen) & 1);
  const fileRec = Buffer.alloc(dataOff + 102);
  fileRec[0] = keyLen;
  fileRec.writeUInt32BE(2, 2);
  fileRec[6] = macRomanNameBytes.length;
  macRomanNameBytes.copy(fileRec, 7);
  fileRec[dataOff] = 2;
  fileRec.writeUInt32BE(16, dataOff + 20);
  fileRec.writeUInt32BE(payload.length, dataOff + 26);
  fileRec.writeUInt16BE(10, dataOff + 74);
  fileRec.writeUInt16BE(1, dataOff + 76);
  payload.copy(img, firstAllocSector * 512 + 10 * blockSize);

  const records = [makeDirRec(1, 2, 'Test'), fileRec];
  const leafOff = catBase + 512;
  img.writeInt8(-1, leafOff + 8);
  img.writeUInt16BE(records.length, leafOff + 10);
  let cursor = 14;
  for (let i = 0; i < records.length; i++) {
    img.writeUInt16BE(cursor, leafOff + 512 - 2 * (i + 1));
    records[i].copy(img, leafOff + cursor);
    cursor += records[i].length;
  }
  img.writeUInt16BE(cursor, leafOff + 512 - 2 * (records.length + 1));
  return img;
}

async function typecheckConsumerAndReadme(scratch: string, readmePath: string, consumerCode: string): Promise<void> {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const readmeMatch = /```ts\n([\s\S]*?)```/.exec(readme);
  expect(readmeMatch, `${readmePath} must include a \`\`\`ts usage snippet`).not.toBeNull();

  const readmeExample = `${readmeMatch![1].trim()}\n`;
  const tsconfig = JSON.stringify({
    compilerOptions: {
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      lib: ['ES2022'],
      types: ['node'],
      strict: true,
      esModuleInterop: true,
      noEmit: true,
      skipLibCheck: false,
    },
    include: ['consumer.ts', 'readme-example.ts'],
  });

  await Promise.all(
    (['module', 'commonjs'] as const).map(async (consumerType) => {
      const checkDir = path.join(scratch, `typecheck-${consumerType}`);
      fs.mkdirSync(checkDir, { recursive: true });
      fs.writeFileSync(path.join(checkDir, 'package.json'), JSON.stringify({ name: 'pkg-consumer', type: consumerType }), 'utf8');
      fs.writeFileSync(path.join(checkDir, 'tsconfig.json'), tsconfig, 'utf8');
      fs.writeFileSync(path.join(checkDir, 'consumer.ts'), consumerCode, 'utf8');
      fs.writeFileSync(path.join(checkDir, 'readme-example.ts'), readmeExample, 'utf8');
      await runTsc(checkDir);
    })
  );
}

describe('standalone feature packages metadata and publish verification', () => {
  it('validates all SDK and feature package manifests and enforces tag prefix/version matching', () => {
    const verifyScript = path.join(ROOT, 'scripts', 'verify-sdk-publish.mjs');

    const noTagOut = execFileSync(process.execPath, [verifyScript], { cwd: ROOT, encoding: 'utf8' });
    expect(noTagOut).toContain('verify-sdk-publish: ok');
    expect(noTagOut).toContain('version=1.1.0');
    expect(noTagOut).toContain('featurePackagesVersion=mixed');
    expect(noTagOut).toContain('filefairy-archive[npm]');
    expect(noTagOut).toContain('filefairy-format-signatures[npm]');
    expect(noTagOut).toContain('filefairy-mcp[npm]');
    expect(noTagOut).toContain('filefairy-subtitles[npm]');

    const sdkTagOut = execFileSync(process.execPath, [verifyScript, '--tag', 'refs/tags/sdk-v1.1.0'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(sdkTagOut).toContain('verify-sdk-publish: ok');

    for (const badTag of ['refs/tags/packages-v1.0.1', 'refs/tags/packages-v1.0.0', 'refs/tags/packages-v9.9.9', 'refs/tags/other-v1.0.0']) {
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [verifyScript, '--tag', badTag], { cwd: ROOT, stdio: 'pipe' });
      } catch (err) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      expect(exitCode, `expected non-zero exit for ${badTag}`).toBe(1);
    }
  });
});

describe('feature package source ownership', () => {
  it('keeps workspace package sources free of reverse imports into the app', () => {
    const packageDirs = fs
      .readdirSync(PACKAGES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(PACKAGES_DIR, entry.name, 'src'))
      .filter((dir) => fs.existsSync(dir));
    expect(packageDirs.length).toBeGreaterThanOrEqual(4);
    const reverseImport = /from\s+['"](?:\.\.\/)+src\/|from\s+['"]@\//;
    for (const dir of packageDirs) {
      const walk = (current: string): void => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile() && entry.name.endsWith('.ts')) {
            const content = fs.readFileSync(full, 'utf8');
            expect(content, `${path.relative(ROOT, full)} must not import app sources`).not.toMatch(reverseImport);
          }
        }
      };
      walk(dir);
    }
  });
});

describe('filefairy-subtitles packed tarball verification', () => {
  it('packs cleanly with zero dependencies and executes identically in CJS, ESM, and NodeNext TypeScript', async () => {
    const spec = PACKAGES[2];
    const { scratch, installedDir, packedFiles } = await unpackBuiltPackage(spec);

    for (const required of spec.requiredFiles) {
      expect(packedFiles, `missing ${required}`).toContain(required);
    }
    assertNoLeakedMapsOrLegacyStrings(installedDir, packedFiles);

    const checkScript = `
      const vtt = new TextEncoder().encode('WEBVTT\\n\\n00:00:01.000 --> 00:00:02.500\\nHi\\n\\n00:00:03.000 --> 00:00:04.000\\nBye\\n');
      const srt = '1\\n-00:00:01,000 --> 00:00:02,000\\nEarly\\n\\n2\\n00:00:03,000 --> 00:00:04,500\\nSecond\\n';
      const sub = '{1}{1}25.000\\n{10}{50}Frame cue\\n';
      const bin = Uint8Array.from([0x57, 0x45, 0x42, 0x56, 0x54, 0x54, 0x00, 0x0a]);
      const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('WEBVTT\\n', 'utf16le')]);
      const summary = {
        formats: api.SUBTITLE_FORMATS,
        vttHead: api.isSubtitleHead('vtt', vtt),
        vttCues: api.countSubtitleCues('vtt', api.subtitleTextOfBytes(vtt)),
        vttAsSrtCues: api.countSubtitleCues('srt', api.subtitleTextOfBytes(vtt)),
        srtCues: api.countSubtitleCues('srt', srt),
        subCues: api.countSubtitleCues('sub', sub),
        binRejected: api.isSubtitleHead('vtt', bin),
        utf16Head: api.isSubtitleHead('vtt', utf16),
        emptyHead: api.isSubtitleHead('srt', new Uint8Array(0)),
        mime: api.SUBTITLE_DEFINITIONS.srt.mimeType,
        guardTrue: api.isSubtitleFormat('ass'),
        guardFalse: api.isSubtitleFormat('mp4'),
      };
      console.log(JSON.stringify(summary));
    `;

    const expected = {
      formats: ['srt', 'vtt', 'ass', 'ssa', 'sub'],
      vttHead: true,
      vttCues: 2,
      vttAsSrtCues: 0,
      srtCues: 2,
      subCues: 1,
      binRejected: false,
      utf16Head: true,
      emptyHead: false,
      mime: 'application/x-subrip',
      guardTrue: true,
      guardFalse: false,
    };

    const [{ stdout: cjsOut }, { stdout: esmOut }] = await Promise.all([
      execFileAsync(process.execPath, ['-e', `const api = require('filefairy-subtitles');\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      execFileAsync(process.execPath, ['--input-type=module', '-e', `import * as api from 'filefairy-subtitles';\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      typecheckConsumerAndReadme(
        scratch,
        path.join(installedDir, 'README.md'),
        [
          `import { SUBTITLE_DEFINITIONS, SUBTITLE_FORMATS, countSubtitleCues, hasSubtitleHeader, isSubtitleFormat, isSubtitleHead, type SubtitleFormat } from 'filefairy-subtitles';`,
          `const fmt: SubtitleFormat = 'srt';`,
          `const def = SUBTITLE_DEFINITIONS[fmt];`,
          `const n: number = countSubtitleCues(fmt, '1\\n00:00:01,000 --> 00:00:02,000\\nHi\\n');`,
          `const ok: boolean = hasSubtitleHeader(fmt, '') && isSubtitleHead(fmt, new Uint8Array(0)) && isSubtitleFormat('vtt');`,
          `void SUBTITLE_FORMATS; void def.mimeType; void n; void ok;`,
        ].join('\n')
      ),
      typecheckWithoutNodeTypes(
        scratch,
        spec.name,
        `import { isSubtitleHead, countSubtitleCues } from 'filefairy-subtitles';\nvoid isSubtitleHead('vtt', new Uint8Array(0));\nvoid countSubtitleCues('srt', '');\n`
      ),
    ]);
    expect(JSON.parse(cjsOut)).toEqual(expected);
    expect(JSON.parse(esmOut)).toEqual(expected);
  }, 30_000);
});

describe('filefairy-format-signatures packed tarball verification', () => {
  it('packs cleanly with zero dependencies and executes identically in CJS, ESM, and NodeNext TypeScript', async () => {
    const spec = PACKAGES[1];
    const { scratch, installedDir, packedFiles } = await unpackBuiltPackage(spec);

    for (const required of spec.requiredFiles) {
      expect(packedFiles, `missing ${required}`).toContain(required);
    }
    assertNoLeakedMapsOrLegacyStrings(installedDir, packedFiles);

    const checkScript = `
      const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const paddedPng = Uint8Array.from([0x00, 0x00, 0x00, 0x00, ...png, 0xff]);
      const slicedPng = paddedPng.subarray(4, 12);
      const elf = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
      const macho = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]);
      const pdfWithOffset = Buffer.from('\\n\\n%PDF-1.7\\n');
      const utf16Text = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello', 'utf16le')]);

      let spoofErrCode = null;
      try {
        api.assertNotSpoofedFile(png, 'pdf', 'fake.pdf');
      } catch (err) {
        if (err instanceof api.FileExtensionSpoofError) spoofErrCode = err.refusalCode;
      }

      let emptyErrCode = null;
      try {
        api.assertNotSpoofedFile(new Uint8Array(0), 'png', 'empty.png');
      } catch (err) {
        if (err instanceof api.FileExtensionSpoofError) emptyErrCode = err.refusalCode;
      }

      console.log(JSON.stringify({
        pngMime: api.sniffMimeTypeFromMagicBytes(png),
        slicedPngMime: api.sniffMimeTypeFromMagicBytes(slicedPng),
        pngValid: api.isFormatCompatibleWithMagicBytes(png, 'png'),
        pngAsPdf: api.isFormatCompatibleWithMagicBytes(png, 'pdf'),
        elfRejected: api.isFormatCompatibleWithMagicBytes(elf, 'txt'),
        machoRejected: api.isFormatCompatibleWithMagicBytes(macho, 'txt'),
        machoDetected: api.isMachO(macho),
        hasPdf: api.hasPdfHeader(pdfWithOffset),
        trimmedPdfHead: Buffer.from(api.pdfFromHeader(pdfWithOffset)).toString('ascii'),
        utf16Detected: api.isUtf16LeText(utf16Text),
        mpegFalseOnUtf16: api.isMpegAudioSync(utf16Text),
        spoofErrCode,
        emptyErrCode,
      }));
    `;

    const expected = {
      pngMime: 'image/png',
      slicedPngMime: 'image/png',
      pngValid: true,
      pngAsPdf: false,
      elfRejected: false,
      machoRejected: false,
      machoDetected: true,
      hasPdf: true,
      trimmedPdfHead: '%PDF-1.7\n',
      utf16Detected: true,
      mpegFalseOnUtf16: false,
      spoofErrCode: 'spoofed_file',
      emptyErrCode: 'spoofed_file',
    };

    const [{ stdout: cjsOut }, { stdout: esmOut }] = await Promise.all([
      execFileAsync(process.execPath, ['-e', `const api = require('filefairy-format-signatures');\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', `import * as api from 'filefairy-format-signatures';\n${checkScript}`],
        { cwd: scratch, encoding: 'utf8' }
      ),
      typecheckConsumerAndReadme(
        scratch,
        path.join(installedDir, 'README.md'),
        [
          `import { FileExtensionSpoofError, assertNotSpoofedFile, isFormatCompatibleWithMagicBytes, readCompoundFileRoot, sniffMimeTypeFromMagicBytes, type CompoundFileRoot } from 'filefairy-format-signatures';`,
          `const buf = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);`,
          `const mime: string | undefined = sniffMimeTypeFromMagicBytes(buf);`,
          `const ok: boolean = isFormatCompatibleWithMagicBytes(buf, 'png');`,
          `const root: CompoundFileRoot = readCompoundFileRoot(buf);`,
          `assertNotSpoofedFile(buf, 'png', 'a.png');`,
          `const err = new FileExtensionSpoofError('mismatch');`,
          `const nodeBuf = Buffer.from(buf);`,
          `void sniffMimeTypeFromMagicBytes(nodeBuf);`,
          `void mime; void ok; void root; void err.refusalCode;`,
        ].join('\n')
      ),
      typecheckWithoutNodeTypes(
        scratch,
        spec.name,
        [
          `import { assertNotSpoofedFile, isFormatCompatibleWithMagicBytes, sniffMimeTypeFromMagicBytes } from 'filefairy-format-signatures';`,
          `const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);`,
          `void sniffMimeTypeFromMagicBytes(bytes);`,
          `void isFormatCompatibleWithMagicBytes(bytes, 'png');`,
          `assertNotSpoofedFile(bytes, 'png', 'a.png');`,
        ].join('\n')
      ),
    ]);
    expect(JSON.parse(cjsOut)).toEqual(expected);
    expect(JSON.parse(esmOut)).toEqual(expected);
  }, 30_000);
});

describe('filefairy-archive packed tarball verification', () => {
  it('packs cleanly with NOTICE and iconv-lite only, and executes identically in CJS, ESM, and NodeNext TypeScript', async () => {
    const spec = PACKAGES[0];
    const { scratch, installedDir, packedFiles } = await unpackBuiltPackage(spec);

    for (const required of spec.requiredFiles) {
      expect(packedFiles, `missing ${required}`).toContain(required);
    }
    assertNoLeakedMapsOrLegacyStrings(installedDir, packedFiles);

    const fixturesDir = path.join(scratch, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tests', 'fixtures', 'ace', 'license1.ace'), path.join(fixturesDir, 'license1.ace'));
    fs.copyFileSync(path.join(ROOT, 'tests', 'fixtures', 'ace', 'license2.ace'), path.join(fixturesDir, 'license2.ace'));
    fs.copyFileSync(path.join(ROOT, 'tests', 'fixtures', 'archive-sources', 'probe.rz'), path.join(fixturesDir, 'probe.rz'));
    // Mac OS Roman 0x8e = 'é'
    fs.writeFileSync(
      path.join(fixturesDir, 'classic.hfs'),
      buildMinimalHfsImage(Buffer.from([0x63, 0x61, 0x66, 0x8e, 0x2e, 0x74, 0x78, 0x74]), Buffer.from('classic hfs payload', 'utf8'))
    );
    fs.writeFileSync(
      path.join(fixturesDir, 'stored.rar'),
      buildStoredRar4([{ name: 'notes.txt', data: Buffer.from('stored rar4 payload', 'utf8') }])
    );

    const checkScript = `
      const fs = require('node:fs');
      const path = require('node:path');
      const zlib = require('node:zlib');
      const iconv = require('iconv-lite');
      function crc16Arc(data) {
        let crc = 0;
        for (let i = 0; i < data.length; i++) {
          crc ^= data[i];
          for (let b = 0; b < 8; b++) crc = (crc & 1) ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
        }
        return crc & 0xffff;
      }
      function makeArc(nameBytes, payload) {
        const hdr = Buffer.alloc(29);
        hdr[0] = 0x1a;
        hdr[1] = 2; // stored
        nameBytes.copy(hdr, 2, 0, Math.min(nameBytes.length, 13));
        hdr.writeUInt32LE(payload.length, 15);
        hdr.writeUInt16LE(0, 19);
        hdr.writeUInt16LE(0, 21);
        hdr.writeUInt16LE(crc16Arc(payload), 23);
        hdr.writeUInt32LE(payload.length, 25);
        return Buffer.concat([hdr, payload, Buffer.from([0x1a, 0x00])]);
      }
      function makeAlz(nameBytes, payload, deflate = false) {
        const body = deflate ? zlib.deflateRawSync(payload) : payload;
        const head = Buffer.alloc(8);
        head.writeUInt32LE(0x015a4c41, 0);
        const local = Buffer.alloc(4 + 9 + 2 + 4 + 4 + 4 + nameBytes.length);
        let o = 0;
        local.writeUInt32LE(0x015a4c42, o); o += 4;
        local.writeUInt16LE(nameBytes.length, o); o += 2;
        local[o++] = 0; // attr
        local.writeUInt32LE(0, o); o += 4;
        local[o++] = 0x40; // 4-byte sizes, unencrypted
        local[o++] = 0; // reserved
        local[o++] = deflate ? 2 : 0; // method deflate or store
        local[o++] = 0; // reserved
        local.writeUInt32LE(zlib.crc32(payload) >>> 0, o); o += 4;
        local.writeUInt32LE(body.length, o); o += 4;
        local.writeUInt32LE(payload.length, o); o += 4;
        nameBytes.copy(local, o);
        const end = Buffer.alloc(4);
        end.writeUInt32LE(0x025a4c43, 0);
        return Buffer.concat([head, local, body, end]);
      }

      (async () => {
        const payload = Buffer.from('hello filefairy archive', 'utf8');
        // CP437 0x82 = 'é'
        const arcBuf = makeArc(Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]), payload);
        const alzBuf = makeAlz(iconv.encode('한글.txt', 'cp949'), payload, true);
        const badTraversalAlz = makeAlz(Buffer.from('../escape.txt', 'utf8'), payload, false);

        const ace1Buf = fs.readFileSync(path.join('fixtures', 'license1.ace'));
        const ace2Buf = fs.readFileSync(path.join('fixtures', 'license2.ace'));
        const hfsBuf = fs.readFileSync(path.join('fixtures', 'classic.hfs'));
        const rzBuf = fs.readFileSync(path.join('fixtures', 'probe.rz'));
        const rarBuf = fs.readFileSync(path.join('fixtures', 'stored.rar'));

        const arcFiles = await api.extractArcArchive(arcBuf);
        const alzFiles = await api.extractAlzArchive(alzBuf);
        const ace1Files = await api.extractAceArchive(ace1Buf);
        const ace2Files = await api.extractAceArchive(ace2Buf);
        const hfsExtracted = api.extractClassicHfsArchive(hfsBuf);
        const hfsOutDir = fs.mkdtempSync(path.join('fixtures', 'hfs-out-'));
        const hfsDirRes = api.extractClassicHfsToDir(path.join('fixtures', 'classic.hfs'), hfsOutDir);
        const hfsDiskText = fs.readFileSync(path.join(hfsOutDir, 'café.txt'), 'utf8');
        const rzOut = api.decompressRz(rzBuf, 1024 * 1024);
        const rarEntries = api.readStoredRar4(rarBuf, 10);

        let traversalReason = null;
        try {
          await api.extractAlzArchive(badTraversalAlz);
        } catch (err) {
          if (err instanceof api.UnsafeArchiveError) traversalReason = err.reason;
        }

        let aceEmptyErr = false;
        try {
          api.readAceArchive(Buffer.alloc(0));
        } catch (err) {
          aceEmptyErr = err instanceof api.CorruptStreamError;
        }

        let hfsEmptyErr = false;
        try {
          api.readClassicHfsVolume(Buffer.alloc(0));
        } catch (err) {
          hfsEmptyErr = err instanceof api.UnreadableArchiveError;
        }

        let rzEmptyErr = false;
        try {
          api.decompressRz(Buffer.alloc(0), 1024);
        } catch (err) {
          rzEmptyErr = err instanceof api.CorruptStreamError;
        }

        let rzLimitStatus = null;
        try {
          api.decompressRz(rzBuf, 4);
        } catch (err) {
          if (err instanceof api.DecompressionLimitError) rzLimitStatus = err.status;
        }

        let collisionErr = false;
        try {
          api.resolveArchiveEntryCollisions([{ filename: 'a.txt' }, { filename: 'a.txt' }], 'error');
        } catch (err) {
          collisionErr = err instanceof api.ArchiveEntryCollisionError;
        }

        const renamed = api.resolveArchiveEntryCollisions([{ filename: 'a.txt' }, { filename: 'a.txt' }], 'rename').map((f) => f.filename);

        console.log(JSON.stringify({
          isArc: api.isArcArchive(arcBuf),
          isAlz: api.isAlzArchive(alzBuf),
          isAce1: api.isAceArchive(ace1Buf),
          isAceFalse: api.isAceArchive(Buffer.alloc(16)),
          isHfs: api.isClassicHfsBuffer(hfsBuf),
          isHfsFalse: api.isClassicHfsBuffer(Buffer.alloc(16)),
          hasRar4: api.hasRar4Marker(rarBuf),
          rarNull: api.readStoredRar4(Buffer.alloc(16), 10) === null,
          arcName: arcFiles[0].filename,
          arcText: arcFiles[0].buffer.toString('utf8'),
          alzName: alzFiles[0].filename,
          alzText: alzFiles[0].buffer.toString('utf8'),
          ace1Name: ace1Files[0].filename,
          ace1Crc: zlib.crc32(ace1Files[0].buffer) >>> 0,
          ace2Crc: zlib.crc32(ace2Files[0].buffer) >>> 0,
          hfsName: hfsExtracted.files[0].filename,
          hfsText: hfsExtracted.files[0].buffer.toString('utf8'),
          hfsDirCount: hfsDirRes.entryCount,
          hfsDiskText,
          rzFirstLine: rzOut.toString('utf8').split('\\n')[0],
          rarEntryName: rarEntries[0].name,
          rarEntryText: rarEntries[0].data.toString('utf8'),
          traversalReason,
          aceEmptyErr,
          hfsEmptyErr,
          rzEmptyErr,
          rzLimitStatus,
          collisionErr,
          renamed,
        }));
      })().catch((err) => { console.error(err); process.exit(1); });
    `;

    const expected = {
      isArc: true,
      isAlz: true,
      isAce1: true,
      isAceFalse: false,
      isHfs: true,
      isHfsFalse: false,
      hasRar4: true,
      rarNull: true,
      arcName: 'café.txt',
      arcText: 'hello filefairy archive',
      alzName: '한글.txt',
      alzText: 'hello filefairy archive',
      ace1Name: 'LICENSE',
      ace1Crc: 0x7b5d04bc,
      ace2Crc: 0x7b5d04bc,
      hfsName: 'café.txt',
      hfsText: 'classic hfs payload',
      hfsDirCount: 1,
      hfsDiskText: 'classic hfs payload',
      rzFirstLine: '# Probe heading',
      rarEntryName: 'notes.txt',
      rarEntryText: 'stored rar4 payload',
      traversalReason: 'path-traversal',
      aceEmptyErr: true,
      hfsEmptyErr: true,
      rzEmptyErr: true,
      rzLimitStatus: 413,
      collisionErr: true,
      renamed: ['a.txt', 'a-1.txt'],
    };

    const [{ stdout: cjsOut }, { stdout: esmOut }] = await Promise.all([
      execFileAsync(process.execPath, ['-e', `const api = require('filefairy-archive');\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      execFileAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); import * as api from 'filefairy-archive';\n${checkScript}`,
        ],
        { cwd: scratch, encoding: 'utf8' }
      ),
      typecheckConsumerAndReadme(
        scratch,
        path.join(installedDir, 'README.md'),
        [
          `import { ARCHIVE_SECURITY_LIMITS, CorruptStreamError, DecompressionLimitError, UnsafeArchiveError, decompressRz, extractAceArchive, extractAlzArchive, extractArcArchive, extractClassicHfsArchive, isAceArchive, isAlzArchive, isArcArchive, isClassicHfsBuffer, readStoredRar4, type ArchiveExtractionLimits, type ExtractedArchiveFile } from 'filefairy-archive';`,
          `async function check(buf: Buffer): Promise<ExtractedArchiveFile[]> {`,
          `  const limits: ArchiveExtractionLimits = ARCHIVE_SECURITY_LIMITS;`,
          `  if (isAceArchive(buf)) return extractAceArchive(buf, { limits });`,
          `  if (isAlzArchive(buf)) return extractAlzArchive(buf, { limits });`,
          `  if (isArcArchive(buf)) return extractArcArchive(buf, { limits });`,
          `  if (isClassicHfsBuffer(buf)) return extractClassicHfsArchive(buf, { limits }).files;`,
          `  const limitErr = new DecompressionLimitError('over limit');`,
          `  const status: number = limitErr.status;`,
          `  void decompressRz; void readStoredRar4; void CorruptStreamError; void UnsafeArchiveError; void status;`,
          `  return [];`,
          `}`,
          `void check;`,
        ].join('\n')
      ),
    ]);
    expect(JSON.parse(cjsOut)).toEqual(expected);
    expect(JSON.parse(esmOut)).toEqual(expected);
  }, 30_000);
});

describe('filefairy-mcp packed tarball verification', () => {
  it('packs cleanly with zero dependencies, executes in CJS/ESM/NodeNext TypeScript, and runs bin --version/--help', async () => {
    const spec = PACKAGES[3];
    const { scratch, installedDir, packedFiles } = await unpackBuiltPackage(spec);

    for (const required of spec.requiredFiles) {
      expect(packedFiles, `missing ${required}`).toContain(required);
    }
    assertNoLeakedMapsOrLegacyStrings(installedDir, packedFiles);

    const checkScript = `
      (async () => {
        const server = api.createMcpServer({ apiKey: 'ff_packed_test_key' });
        const init = await api.handleJsonRpcMessage(
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
          server
        );
        const tools = server.getTools().map((t) => t.name);
        const parsed = api.parseCliArgs(['--api-key', 'ff_k', '--timeout', '60000']);
        console.log(JSON.stringify({
          serverName: api.MCP_SERVER_NAME,
          serverVersion: api.MCP_SERVER_VERSION,
          initVersion: init.result.protocolVersion,
          toolCount: tools.length,
          parsedTimeout: parsed.timeoutMs,
          redacted: api.redactMcpText('key=ff_k', ['ff_k']),
        }));
      })().catch((err) => { console.error(err); process.exit(1); });
    `;

    const expected = {
      serverName: 'filefairy-mcp',
      serverVersion: '1.0.0',
      initVersion: '2025-06-18',
      toolCount: 8,
      parsedTimeout: 60_000,
      redacted: 'key=***',
    };

    const binPath = path.join(installedDir, 'bin', 'filefairy-mcp.mjs');
    const [{ stdout: cjsOut }, { stdout: esmOut }, { stdout: versionOut }, { stdout: helpOut }] = await Promise.all([
      execFileAsync(process.execPath, ['-e', `const api = require('filefairy-mcp');\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      execFileAsync(process.execPath, ['--input-type=module', '-e', `import * as api from 'filefairy-mcp';\n${checkScript}`], {
        cwd: scratch,
        encoding: 'utf8',
      }),
      execFileAsync(process.execPath, [binPath, '--version'], { cwd: scratch, encoding: 'utf8' }),
      execFileAsync(process.execPath, [binPath, '--help'], { cwd: scratch, encoding: 'utf8' }),
      typecheckConsumerAndReadme(
        scratch,
        path.join(installedDir, 'README.md'),
        [
          `import { createMcpServer, handleJsonRpcMessage, parseCliArgs, redactMcpText, type McpServer } from 'filefairy-mcp';`,
          `const server: McpServer = createMcpServer({ apiKey: 'ff_test', timeoutMs: 95_000, maxInlineDownloadBytes: 1024 });`,
          `void handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }, server);`,
          `void server.callTool('list_formats', {});`,
          `void parseCliArgs(['--timeout', '5000']);`,
          `void redactMcpText('secret', ['secret']);`,
        ].join('\n')
      ),
    ]);

    expect(JSON.parse(cjsOut)).toEqual(expected);
    expect(JSON.parse(esmOut)).toEqual(expected);
    expect(versionOut.trim()).toBe('1.0.0');
    expect(helpOut).toContain('FileFairy MCP Server');
    expect(helpOut).toContain('--timeout <ms>');
  }, 30_000);
});

describe('feature package bundle hygiene, tree-shaking, and Node 20 CRC-32 fallback', () => {
  it('excludes unused packages/internal exports from filefairy-archive dist/index.mjs', () => {
    const internalPkg = JSON.parse(fs.readFileSync(path.join(PACKAGES_DIR, 'internal', 'package.json'), 'utf8')) as {
      sideEffects?: boolean;
    };
    expect(internalPkg.sideEffects).toBe(false);

    for (const spec of PACKAGES) {
      const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGES_DIR, spec.dir, 'package.json'), 'utf8')) as {
        engines?: { node?: string };
        sideEffects?: boolean | string[];
      };
      expect(pkg.engines?.node).toBe('>=20.0.0');
      expect(pkg.sideEffects).toEqual(spec.dir === 'filefairy-mcp' ? ['./bin/filefairy-mcp.mjs'] : false);
    }

    const archiveDist = fs.readFileSync(path.join(PACKAGES_DIR, 'filefairy-archive', 'dist', 'index.mjs'), 'utf8');
    expect(archiveDist).toContain('extractAceArchive');
    expect(archiveDist).not.toContain('SUBTITLE_UTF16LE');
    expect(archiveDist).not.toContain('PROBLEM_TYPE_BASE');
  });

  it('tree-shakes single-function imports meaningfully with esbuild', async () => {
    const fmtFullPath = path.join(PACKAGES_DIR, 'filefairy-format-signatures', 'dist', 'index.mjs');
    const subFullPath = path.join(PACKAGES_DIR, 'filefairy-subtitles', 'dist', 'index.mjs');
    const fmtFullBytes = fs.statSync(fmtFullPath).size;
    const subFullBytes = fs.statSync(subFullPath).size;

    const [fmtBundle, subBundle] = await Promise.all([
      esbuild.build({
        stdin: {
          contents: `import { isUtf16LeText } from ${JSON.stringify(fmtFullPath)}; export const check = isUtf16LeText;`,
          resolveDir: ROOT,
          loader: 'js',
        },
        bundle: true,
        format: 'esm',
        write: false,
        treeShaking: true,
      }),
      esbuild.build({
        stdin: {
          contents: `import { isSubtitleFormat } from ${JSON.stringify(subFullPath)}; export const check = isSubtitleFormat;`,
          resolveDir: ROOT,
          loader: 'js',
        },
        bundle: true,
        format: 'esm',
        write: false,
        treeShaking: true,
      }),
    ]);

    const fmtShakenBytes = fmtBundle.outputFiles[0].contents.byteLength;
    const subShakenBytes = subBundle.outputFiles[0].contents.byteLength;

    expect(fmtShakenBytes).toBeLessThan(Math.floor(fmtFullBytes * 0.2));
    expect(subShakenBytes).toBeLessThan(Math.floor(subFullBytes * 0.6));
  });

  it('matches native zlib.crc32 across empty, short, binary, and seeded inputs in crc32Fallback', () => {
    const samples: Uint8Array[] = [
      new Uint8Array(0),
      new TextEncoder().encode('a'),
      new TextEncoder().encode('123456789'),
      new TextEncoder().encode('The quick brown fox jumps over the lazy dog'),
      Uint8Array.from({ length: 256 }, (_v, i) => i),
      Uint8Array.from({ length: 4096 }, (_v, i) => (i * 37 + 13) & 0xff),
    ];

    for (const sample of samples) {
      const expected = zlib.crc32(sample) >>> 0;
      expect(crc32Fallback(sample)).toBe(expected);
      expect(crc32(sample)).toBe(expected);
    }

    // Standard IEEE 802.3 check value for "123456789"
    expect(crc32Fallback(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);

    // Seeded incremental CRC-32 identity across chunk boundaries and arbitrary seeds
    const part1 = new TextEncoder().encode('hello ');
    const part2 = new TextEncoder().encode('filefairy archive!');
    const combined = new Uint8Array([...part1, ...part2]);
    const seededFallback = crc32Fallback(part2, crc32Fallback(part1));
    const seededHelper = crc32(part2, crc32(part1));
    const expectedCombined = zlib.crc32(combined) >>> 0;
    expect(seededFallback).toBe(expectedCombined);
    expect(seededHelper).toBe(expectedCombined);

    for (const seed of [0, 1, 0x12345678, 0xdeadbeef, 0xffffffff]) {
      const sample = samples[4];
      const expectedSeeded = zlib.crc32(sample, seed) >>> 0;
      expect(crc32Fallback(sample, seed)).toBe(expectedSeeded);
      expect(crc32(sample, seed)).toBe(expectedSeeded);
    }
  });
});
