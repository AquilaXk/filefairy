import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeCustomFontKey,
  assertValidCustomFontRefs,
  collectCustomFontStorageKeys,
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
import { userStore } from '../src/lib/auth/user-store';
import { redisKeyStore } from '../src/lib/api-keys/redis-key-store';
import { sandboxHashStore } from '../src/lib/api-keys/sandbox-hashes';
import { STORAGE_OBJECT_NOT_FOUND } from '../src/lib/api-keys/owner-access';
import { POST as v1ConvertPost } from '../src/app/api/v1/convert/route';
import { POST as webConvertPost } from '../src/app/api/convert/route';
import { POST as v1JobsPost } from '../src/app/api/v1/jobs/route';
import { POST as queueJobsPost } from '../src/app/api/queue/jobs/route';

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

  it('collectCustomFontStorageKeys deduplicates keys across top-level options, graph nodes, and tasks', () => {
    const keys = collectCustomFontStorageKeys(
      { customFonts: ['uploads/u1/a.ttf', { storageKey: 'uploads/u1/b.woff2', filename: 'b.woff2' }] },
      {
        nodes: {
          n1: { options: { customFonts: ['uploads/u1/b.woff2', 'uploads/u1/c.otf'] } },
        },
      },
      [{ options: { customFonts: ['uploads/u1/d.ttf'] } }]
    );
    expect(keys).toEqual(['uploads/u1/a.ttf', 'uploads/u1/b.woff2', 'uploads/u1/c.otf', 'uploads/u1/d.ttf']);
  });

  it('rejects foreign-tenant customFonts with uniform 404 across convert, queue/jobs, and v1/jobs (top-level and graph)', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const victim = await userStore.createUser({
      name: 'Font Victim',
      email: `font_victim_${suffix}@easyconvert.local`,
      tier: 'paid',
    });
    const attacker = await userStore.createUser({
      name: 'Font Attacker',
      email: `font_attacker_${suffix}@easyconvert.local`,
      tier: 'paid',
    });
    const attackerKey = (
      await redisKeyStore.generateApiKey(attacker.id, 'Attacker Key', { scopes: ['convert:read', 'convert:write'] })
    ).secretKey;

    const victimFontKey = `uploads/${victim.id}/secret-brand-${suffix}.ttf`;
    const attackerInputKey = `uploads/${attacker.id}/doc-${suffix}.txt`;
    savedKeys.push(victimFontKey, attackerInputKey);
    await storageProvider.saveObject(victimFontKey, TTF_FIXTURE, 'font/ttf', 'secret-brand.ttf');
    await storageProvider.saveObject(attackerInputKey, Buffer.from('hello world'), 'text/plain', 'doc.txt');

    // 1. POST /api/v1/convert with foreign customFonts -> uniform 404
    const v1Form = new FormData();
    v1Form.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'doc.txt');
    v1Form.append('targetFormat', 'pdf');
    v1Form.append('options', JSON.stringify({ customFonts: [{ storageKey: victimFontKey }] }));
    const v1Res = await v1ConvertPost(
      new NextRequest('http://localhost:3000/api/v1/convert', {
        method: 'POST',
        headers: { Authorization: `Bearer ${attackerKey}` },
        body: v1Form,
      })
    );
    expect(v1Res.status).toBe(404);
    expect((await v1Res.json()).detail).toBe(STORAGE_OBJECT_NOT_FOUND);

    // 2. POST /api/convert with foreign customFonts -> uniform 404
    const webForm = new FormData();
    webForm.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'doc.txt');
    webForm.append('targetFormat', 'pdf');
    webForm.append('options', JSON.stringify({ customFonts: [{ storageKey: victimFontKey }] }));
    const webRes = await webConvertPost(
      new NextRequest('http://localhost:3000/api/convert', {
        method: 'POST',
        headers: { Authorization: `Bearer ${attackerKey}` },
        body: webForm,
      })
    );
    expect(webRes.status).toBe(404);
    expect((await webRes.json()).detail).toBe(STORAGE_OBJECT_NOT_FOUND);

    // 3. POST /api/queue/jobs with foreign customFonts -> uniform 404
    const queueRes = await queueJobsPost(
      new NextRequest('http://localhost:3000/api/queue/jobs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${attackerKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          storageKey: attackerInputKey,
          originalFilename: 'doc.txt',
          targetFormat: 'pdf',
          options: { customFonts: [{ storageKey: victimFontKey }] },
        }),
      })
    );
    expect(queueRes.status).toBe(404);
    expect((await queueRes.json()).error).toBe(STORAGE_OBJECT_NOT_FOUND);

    // 4. POST /api/v1/jobs top-level options.customFonts -> uniform 404
    const jobsTopRes = await v1JobsPost(
      new NextRequest('http://localhost:3000/api/v1/jobs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${attackerKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          storageKey: attackerInputKey,
          originalFilename: 'doc.txt',
          targetFormat: 'pdf',
          options: { customFonts: [{ storageKey: victimFontKey }] },
        }),
      })
    );
    expect(jobsTopRes.status).toBe(404);
    expect((await jobsTopRes.json()).detail).toBe(STORAGE_OBJECT_NOT_FOUND);

    // 5. POST /api/v1/jobs inside graph.nodes[*].options.customFonts -> uniform 404
    const jobsGraphRes = await v1JobsPost(
      new NextRequest('http://localhost:3000/api/v1/jobs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${attackerKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          graph: {
            nodes: {
              imp: { op: 'import.upload', storageKey: attackerInputKey, filename: 'doc.txt' },
              conv: {
                op: 'convert',
                input: 'imp',
                targetFormat: 'pdf',
                options: { customFonts: [{ storageKey: victimFontKey }] },
              },
              exp: { op: 'export.internal', input: 'conv' },
            },
          },
        }),
      })
    );
    expect(jobsGraphRes.status).toBe(404);
    expect((await jobsGraphRes.json()).detail).toBe(STORAGE_OBJECT_NOT_FOUND);
  });

  it('blocks sandbox API keys from bypassing hash allowlist via options.customFonts on /api/v1/convert and /api/v1/jobs', async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const user = await userStore.createUser({
      name: 'Sandbox Font Tester',
      email: `sandbox_font_${suffix}@easyconvert.local`,
      tier: 'paid',
    });
    const sandboxKey = (
      await redisKeyStore.generateApiKey(user.id, 'Sandbox Key', {
        scopes: ['convert:read', 'convert:write'],
        sandbox: true,
      })
    ).secretKey;

    const docBytes = Buffer.from(`sandbox-allowed-doc-${suffix}`);
    const docHash = crypto.createHash('sha256').update(docBytes).digest('hex');
    await sandboxHashStore.registerHash(user.id, docHash, 'allowed-doc');

    const ownDocKey = `uploads/${user.id}/allowed-doc-${suffix}.txt`;
    const unallowedFontKey = `uploads/${user.id}/unallowed-font-${suffix}.ttf`;
    savedKeys.push(ownDocKey, unallowedFontKey);
    await storageProvider.saveObject(ownDocKey, docBytes, 'text/plain', 'doc.txt');
    await storageProvider.saveObject(unallowedFontKey, TTF_FIXTURE, 'font/ttf', 'unallowed.ttf');

    // 1. POST /api/v1/convert with allowlisted document + un-allowlisted own customFonts -> 403 sandbox_file_not_allowed
    const form = new FormData();
    form.append('file', new Blob([docBytes], { type: 'text/plain' }), 'doc.txt');
    form.append('targetFormat', 'pdf');
    form.append('options', JSON.stringify({ customFonts: [{ storageKey: unallowedFontKey }] }));
    const convRes = await v1ConvertPost(
      new NextRequest('http://localhost:3000/api/v1/convert', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sandboxKey}` },
        body: form,
      })
    );
    expect(convRes.status).toBe(403);
    expect((await convRes.json()).code).toBe('sandbox_file_not_allowed');

    // 2. POST /api/v1/jobs with allowlisted document + un-allowlisted own customFonts -> 403 sandbox_file_not_allowed
    const jobRes = await v1JobsPost(
      new NextRequest('http://localhost:3000/api/v1/jobs', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sandboxKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          storageKey: ownDocKey,
          originalFilename: 'doc.txt',
          targetFormat: 'pdf',
          options: { customFonts: [{ storageKey: unallowedFontKey }] },
        }),
      })
    );
    expect(jobRes.status).toBe(403);
    expect((await jobRes.json()).code).toBe('sandbox_file_not_allowed');
  });

  it('imports custom-fonts, libreoffice-pool, and engines in NODE_ENV=production without STORAGE_DRIVER and defers storage loading', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevStorageDriver = process.env.STORAGE_DRIVER;
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-font-prod-env-'));
    try {
      vi.resetModules();
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.STORAGE_DRIVER;

      const freshFonts = await import('../src/lib/conversions/custom-fonts');
      const freshPool = await import('../src/worker/libreoffice-pool');
      const freshEngines = await import('../src/worker/engines');
      expect(typeof freshFonts.stageCustomFonts).toBe('function');
      expect(typeof freshPool.LibreOfficePoolManager).toBe('function');
      expect(typeof freshEngines.executeWorkerConversion).toBe('function');

      await expect(
        freshFonts.stageCustomFonts([], { cacheDir: path.join(jobDir, 'fc-cache') })
      ).rejects.toMatchObject({ name: 'CustomFontError', reason: 'invalid-options' });

      const staged = await freshFonts.stageCustomFonts([{ storageKey: 'uploads/u1/brand.ttf' }], {
        cacheDir: path.join(jobDir, 'fc-cache'),
        loadFont: async () => TTF_FIXTURE,
      });
      try {
        expect(staged.faceCount).toBe(1);
        expect(fs.existsSync(staged.fontconfigFile)).toBe(true);
      } finally {
        await staged.cleanup();
      }
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
      if (prevNodeEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      if (prevStorageDriver === undefined) delete process.env.STORAGE_DRIVER;
      else process.env.STORAGE_DRIVER = prevStorageDriver;
      vi.resetModules();
    }
  });
});
