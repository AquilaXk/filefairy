import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeCustomFontKey,
  assertValidCustomFontRefs,
  CustomFontError,
  MAX_CUSTOM_FONT_FACES,
  MAX_CUSTOM_FONT_FILE_BYTES,
  MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES,
  readLocalCustomFontFile,
  renderCustomFontconfigXml,
  stageCustomFonts,
  validateCustomFontBuffer,
} from '../src/lib/conversions/custom-fonts';
import { InflateBudget } from '../src/lib/conversions/bounded-inflate';
import { decodeSfnt } from '../src/lib/conversions/font';
import { assertConversionOptionsObject } from '../src/lib/conversions/options-guard';
import { ConversionOptionsSchema } from '../src/lib/api/contracts/schemas';
import { validateOrProblem } from '../src/lib/api/contracts/validate';
import { storageProvider } from '../src/lib/storage';
import { LibreOfficePoolManager } from '../src/worker/libreoffice-pool';

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'woff2');
const readFixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES_DIR, name));

const TTF_FIXTURE = readFixture('dejavu-sans-latin.reference-decoded.ttf');
const OTF_FIXTURE = readFixture('synthetic-cff.reference-decoded.otf');
const WOFF2_TTF_FIXTURE = readFixture('dejavu-sans-latin.reference.woff2');
const WOFF2_OTF_FIXTURE = readFixture('synthetic-cff.reference.woff2');

const tempDirs: string[] = [];
const savedKeys: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const key of savedKeys.splice(0)) {
    await Promise.resolve(storageProvider.deleteObject(key)).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('custom-fonts validation & staging', () => {
  it('stages valid TTF, OTF, and transcoded WOFF2 faces as 0o444 files in an ephemeral 0o500 fontsDir outside jobSubdir', async () => {
    const jobSubdir = makeTempDir('cf-job-');
    const fontsByKey: Record<string, Buffer> = {
      'uploads/u1/sans.ttf': TTF_FIXTURE,
      'uploads/u1/cff.otf': OTF_FIXTURE,
      'uploads/u1/web-ttf.woff2': WOFF2_TTF_FIXTURE,
      'uploads/u1/web-otf.woff2': WOFF2_OTF_FIXTURE,
    };

    const staged = await stageCustomFonts(
      [
        'uploads/u1/sans.ttf',
        { storageKey: 'uploads/u1/cff.otf', filename: 'cff.otf' },
        'uploads/u1/web-ttf.woff2',
        'uploads/u1/web-otf.woff2',
      ],
      {
        cacheDir: path.join(jobSubdir, 'fc-cache'),
        loadFont: async (ref) => {
          const buf = fontsByKey[ref.storageKey];
          if (!buf) throw new Error('missing');
          return buf;
        },
      }
    );

    try {
      expect(staged.faceCount).toBe(4);
      expect(staged.totalDecodedBytes).toBeGreaterThan(0);

      // Strictly outside jobSubdir
      const rel = path.relative(jobSubdir, staged.fontsDir);
      expect(rel.startsWith('..') || path.isAbsolute(rel)).toBe(true);

      // fontsDir mode is 0o500
      const dirStat = fs.statSync(staged.fontsDir);
      expect(dirStat.mode & 0o777).toBe(0o500);

      // Staged files are 0o444 regular files with expected extensions (WOFF2 transcoded to SFNT)
      const entries = fs.readdirSync(staged.fontsDir).sort();
      expect(entries).toEqual(['font-00.ttf', 'font-01.otf', 'font-02.ttf', 'font-03.otf', 'fonts.conf']);
      for (const name of entries) {
        const fileStat = fs.lstatSync(path.join(staged.fontsDir, name));
        expect(fileStat.isFile()).toBe(true);
        expect(fileStat.isSymbolicLink()).toBe(false);
        expect(fileStat.mode & 0o777).toBe(0o444);
      }

      // Every staged font parses cleanly as canonical SFNT
      for (const name of ['font-00.ttf', 'font-01.otf', 'font-02.ttf', 'font-03.otf']) {
        const parsed = decodeSfnt(fs.readFileSync(path.join(staged.fontsDir, name)), name);
        expect(parsed.numTables).toBeGreaterThanOrEqual(4);
        expect(parsed.tables['head']).toBeDefined();
      }

      // fonts.conf contents
      const conf = fs.readFileSync(staged.fontconfigFile, 'utf8');
      expect(conf).toContain('<include>/etc/fonts/fonts.conf</include>');
      expect(conf).toContain(`<dir>${staged.fontsDir}</dir>`);
      expect(conf).toContain(`<cachedir>${path.join(jobSubdir, 'fc-cache')}</cachedir>`);
    } finally {
      await staged.cleanup();
    }

    // Cleanup removed fontsDir and is idempotent
    expect(fs.existsSync(staged.fontsDir)).toBe(false);
    await expect(staged.cleanup()).resolves.toBeUndefined();
  });

  it('rejects more than 16 font entries, oversized single files, and total decoded byte budget overflow', async () => {
    const tooMany = Array.from({ length: MAX_CUSTOM_FONT_FACES + 1 }, (_, i) => `uploads/f${i}.ttf`);
    expect(() => assertValidCustomFontRefs(tooMany)).toThrow(CustomFontError);
    try {
      assertValidCustomFontRefs(tooMany);
    } catch (err) {
      expect((err as CustomFontError).reason).toBe('too-many-faces');
    }

    // Single file > 16 MiB
    const oversized = Buffer.alloc(MAX_CUSTOM_FONT_FILE_BYTES + 1);
    oversized.writeUInt32BE(0x00010000, 0);
    expect(() => validateCustomFontBuffer(oversized, 'huge.ttf')).toThrow(CustomFontError);
    try {
      validateCustomFontBuffer(oversized, 'huge.ttf');
    } catch (err) {
      expect((err as CustomFontError).reason).toBe('file-too-large');
    }

    // Total decoded bytes > 32 MiB via InflateBudget
    const tightBudget = new InflateBudget(TTF_FIXTURE.length - 1);
    try {
      validateCustomFontBuffer(TTF_FIXTURE, 'over-budget.ttf', tightBudget);
      expect.unreachable('should have thrown total-size-exceeded');
    } catch (err) {
      expect(err).toBeInstanceOf(CustomFontError);
      expect((err as CustomFontError).reason).toBe('total-size-exceeded');
    }
    expect(MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES).toBe(32 * 1024 * 1024);
  });

  it('rejects path traversal, URI schemes, control characters, and symlinks', async () => {
    for (const badKey of [
      '',
      '../etc/passwd',
      'uploads/../../etc/passwd',
      '/etc/passwd',
      'uploads\\evil.ttf',
      'uploads/./evil.ttf',
      'uploads//evil.ttf',
      'file:///etc/passwd',
      'C:evil.ttf',
      'uploads/bad\0name.ttf',
      'uploads/bad\nname.ttf',
    ]) {
      expect(() => assertSafeCustomFontKey(badKey), badKey).toThrow(CustomFontError);
    }

    const root = makeTempDir('cf-local-root-');
    const outside = makeTempDir('cf-outside-');
    const outsideFile = path.join(outside, 'secret.ttf');
    fs.writeFileSync(outsideFile, TTF_FIXTURE);
    const linkPath = path.join(root, 'link.ttf');
    fs.symlinkSync(outsideFile, linkPath);

    await expect(readLocalCustomFontFile('link.ttf', root)).rejects.toMatchObject({
      name: 'CustomFontError',
      reason: 'symlink-rejected',
    });
    await expect(readLocalCustomFontFile('../secret.ttf', root)).rejects.toMatchObject({
      name: 'CustomFontError',
      reason: 'invalid-path',
    });
  });

  it('rejects invalid magic bytes and corrupt SFNT/WOFF2 tables fail-closed', () => {
    // Non-font payloads and disallowed formats (WOFF1, SVG, HTML, PNG, empty)
    for (const badPayload of [
      Buffer.alloc(0),
      Buffer.from('<html>not a font</html>'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
      Buffer.from('wOFF\x00\x01\x00\x00\x00\x00\x00\x2c'),
      Buffer.from('<svg><font id="a"></font></svg>'),
    ]) {
      expect(() => validateCustomFontBuffer(badPayload, 'bad')).toThrow(CustomFontError);
    }

    // Corrupt SFNT: valid magic but truncated table directory
    const truncatedDir = Buffer.alloc(16);
    truncatedDir.writeUInt32BE(0x00010000, 0);
    truncatedDir.writeUInt16BE(5, 4);
    expect(() => validateCustomFontBuffer(truncatedDir, 'trunc.ttf')).toThrow(CustomFontError);

    // Corrupt SFNT: valid structure with corrupted head magic number
    const badHead = Buffer.from(TTF_FIXTURE);
    const numTables = badHead.readUInt16BE(4);
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      if (badHead.toString('ascii', rec, rec + 4) === 'head') {
        const headOffset = badHead.readUInt32BE(rec + 8);
        badHead.writeUInt32BE(0xdeadbeef, headOffset + 12);
      }
    }
    try {
      validateCustomFontBuffer(badHead, 'bad-head.ttf');
      expect.unreachable('should reject bad head magic');
    } catch (err) {
      expect(err).toBeInstanceOf(CustomFontError);
      expect((err as CustomFontError).reason).toBe('corrupt-font');
    }

    // Corrupt WOFF2 bytes
    const badWoff2 = Buffer.from(WOFF2_TTF_FIXTURE);
    badWoff2[badWoff2.length - 5] ^= 0xff;
    badWoff2[badWoff2.length - 6] ^= 0xff;
    expect(() => validateCustomFontBuffer(badWoff2, 'corrupt.woff2')).toThrow(CustomFontError);
  });

  it('escapes XML metacharacters in fonts.conf and rejects control characters in paths', () => {
    const xml = renderCustomFontconfigXml('/tmp/fonts-<a&"b\'c>', '/tmp/cache-<x&y>');
    expect(xml).toContain('<dir>/tmp/fonts-&lt;a&amp;&quot;b&apos;c&gt;</dir>');
    expect(xml).toContain('<cachedir>/tmp/cache-&lt;x&amp;y&gt;</cachedir>');
    expect(xml).not.toContain('<a&');
    expect(() => renderCustomFontconfigXml('/tmp/bad\npath', '/tmp/cache')).toThrow(CustomFontError);
  });

  it('validates customFonts through options-guard and ConversionOptionsSchema', () => {
    expect(() =>
      assertConversionOptionsObject({ customFonts: ['uploads/a.ttf', { storageKey: 'uploads/b.woff2', filename: 'b.woff2' }] })
    ).not.toThrow();
    expect(() => assertConversionOptionsObject({ customFonts: 'not-an-array' })).toThrow(CustomFontError);
    expect(() => assertConversionOptionsObject({ customFonts: ['../escape.ttf'] })).toThrow(CustomFontError);

    expect(validateOrProblem(ConversionOptionsSchema, { customFonts: ['uploads/a.ttf'] }).ok).toBe(true);
    const overLimit = Array.from({ length: MAX_CUSTOM_FONT_FACES + 1 }, (_, i) => `uploads/f${i}.ttf`);
    expect(validateOrProblem(ConversionOptionsSchema, { customFonts: overLimit }).ok).toBe(false);
  });

  it('wires readDirs + FONTCONFIG_FILE into LibreOfficePoolManager and cleans up on both success and failure', async () => {
    const fontKey = `test-custom-fonts/${Date.now()}-dejavu.woff2`;
    savedKeys.push(fontKey);
    await storageProvider.saveObject(fontKey, WOFF2_TTF_FIXTURE, 'font/woff2', 'dejavu.woff2');

    let observedFontsDir: string | undefined;
    let observedFontconfigFile: string | undefined;
    let shouldFail = false;

    const pool = new LibreOfficePoolManager({
      sofficePath: '/usr/bin/true',
      enabled: true,
      minWorkers: 0,
      maxWorkers: 1,
      executor: async (_bin, args, execOpts) => {
        const outDirIdx = args.indexOf('--outdir');
        const outDir = args[outDirIdx + 1];
        observedFontconfigFile = execOpts?.env?.FONTCONFIG_FILE;
        expect(observedFontconfigFile).toBeDefined();
        observedFontsDir = path.dirname(observedFontconfigFile!);
        expect(execOpts?.readDirs).toContain(observedFontsDir);
        expect(fs.existsSync(observedFontconfigFile!)).toBe(true);
        expect(fs.readdirSync(observedFontsDir)).toContain('font-00.ttf');
        expect(fs.statSync(observedFontsDir).mode & 0o777).toBe(0o500);

        if (shouldFail) {
          throw new Error('simulated soffice crash');
        }
        fs.writeFileSync(path.join(outDir, 'input.pdf'), Buffer.from('%PDF-1.4\n%%EOF\n'));
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, timedOut: false, killedByMemory: false, durationMs: 5, sandboxed: false, sandboxType: 'host' };
      },
    });

    try {
      const ok = await pool.convert(Buffer.from('hello world'), 'txt', 'pdf', { customFonts: [fontKey] }, 'doc.txt');
      expect(ok).not.toBeNull();
      expect(observedFontsDir).toBeDefined();
      expect(fs.existsSync(observedFontsDir!)).toBe(false);
      if (ok?.filePath) fs.rmSync(ok.filePath, { force: true });

      // Failure path still cleans up staged fontsDir
      shouldFail = true;
      observedFontsDir = undefined;
      await expect(
        pool.convert(Buffer.from('hello world'), 'txt', 'pdf', { customFonts: [fontKey] }, 'doc.txt')
      ).rejects.toThrow(/simulated soffice crash/);
      expect(observedFontsDir).toBeDefined();
      expect(fs.existsSync(observedFontsDir!)).toBe(false);
    } finally {
      await pool.shutdown();
    }
  });
});
