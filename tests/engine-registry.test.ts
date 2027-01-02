import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { ENGINE_IDS, ENGINE_NAMES, type EngineId } from '../src/lib/conversions/engine-ids';
import { requiresNativeEngine } from '../src/lib/conversions/native-engine-pairs';
import { OFFICE_FORMAT_ALIAS } from '../src/lib/conversions/office/office-suite-sources';
import {
  buildEngineVersions,
  debianPackageVersion,
  describeEngines,
  engineOfResult,
  enginesForPair,
  installedEngineVersion,
  installedEngineVersions,
  probeEngineVersionsAtStartup,
  resetEngineVersionProbes,
  resolveEngineChoice,
} from '../src/worker/engine-registry';
import { resolveBinaryFor } from '../src/worker/engines-binary';
import { EngineNotOfferedError, EngineVersionNotOfferedError } from '../src/lib/conversions/engine-errors';
import { withBinaryOverrides } from '../src/lib/runtime/binary-overrides';
import { EngineUnavailableError, typedFailureOf } from '../src/lib/types';
import { withBinaryAt, withMissingBinary } from './helpers/native-tools';

/**
 * Which engines a pair lists. The expected lists below are written from what each worker route converts (the engine of the
 * program that draws or writes the pair, and the in-process converter where it converts the pair too), not read from the registry.
 */

/** The wait for a hung probe ends at its own 30 ms timeout; this only catches a wait that never ends. */
const STARTUP_PROBE_HANG_GUARD_MS = 10_000;

const listing = (src: string, tgt: string): string => enginesForPair(src, tgt).map((e) => (e.default ? `${e.id}*` : e.id)).join(' ');

describe('the engines of a pair', () => {
  it.each([
    // An office suite writes the pair and the in-process converter converts it too.
    ['docx', 'pdf', 'libreoffice* easyconvert'],
    ['rtf', 'pdf', 'libreoffice* easyconvert'],
    ['xlsx', 'ods', 'libreoffice* easyconvert'],
    // HTML prefers the office suite, falls back in-process, and offers opt-in offline Chromium rendering; text and Markdown render in-process unless their script needs the suite.
    ['html', 'pdf', 'libreoffice* easyconvert chrome'],
    ['htm', 'pdf', 'libreoffice* easyconvert chrome'],
    ['xhtml', 'pdf', 'libreoffice* easyconvert chrome'],
    ['txt', 'pdf', 'easyconvert* libreoffice'],
    ['md', 'pdf', 'easyconvert* libreoffice'],
    // Only the office suite writes these, or draws these sources.
    ['docx', 'doc', 'libreoffice*'],
    ['docx', 'jpg', 'libreoffice*'],
    ['key', 'pdf', 'libreoffice*'],
    ['keynotes', 'pdf', 'libreoffice*'],
    ['keynotes', 'pptx', 'libreoffice*'],
    ['keynotes', 'zip', 'easyconvert*'],
    ['pot', 'odp', 'libreoffice*'],
    ['pps', 'jpg', 'libreoffice*'],
    ['pps', 'odp', 'libreoffice*'],
    ['pps', 'png', 'libreoffice*'],
    ['csv', 'xls', 'libreoffice*'],
    ['pdf', 'doc', 'libreoffice*'],
    // Page images of a text source are drawn by Poppler from the PDF the converter writes.
    ['txt', 'jpg', 'poppler*'],
    ['pdf', 'png', 'poppler*'],
    ['pdf', 'tiff', 'poppler*'],
    ['pdf', 'txt', 'poppler* easyconvert'],
    ['pdf', 'svg', 'poppler*'],
    ['eps', 'pdf', 'ghostscript*'],
    ['ps', 'png', 'ghostscript*'],
    ['xps', 'pdf', 'ghostxps*'],
    ['djvu', 'pdf', 'djvulibre*'],
    ['pdf', 'mobi', 'calibre*'],
    ['docx', 'azw3', 'calibre*'],
    ['srt', 'vtt', 'ffmpeg*'],
    ['mp3', 'wav', 'ffmpeg*'],
    ['mp4', 'webm', 'ffmpeg*'],
    ['wav', 'flac', 'ffmpeg* easyconvert'],
    ['flac', 'wav', 'ffmpeg* easyconvert'],
    ['svg', 'pdf', 'librsvg* easyconvert'],
    ['zip', 'tar', '7zip* easyconvert'],
    ['tar', 'gz', '7zip* easyconvert'],
    ['rar', 'zip', '7zip*'],
    ['iso', 'zip', '7zip*'],
    ['7z', 'tar', '7zip* easyconvert'],
    ['zip', 'zst', 'easyconvert*'],
    ['cr2', 'jpg', 'libraw*'],
    // The Sigma and Raspberry Pi frames are decoded in-process.
    ['x3f', 'jpg', 'easyconvert*'],
    // No program converts these: the converter is the only engine.
    ['png', 'jpg', 'easyconvert*'],
    ['csv', 'json', 'easyconvert*'],
    ['mp3', 'zip', 'easyconvert*'],
    ['woff2', 'ttf', 'easyconvert*'],
  ])('%s to %s lists %s', (src, tgt, expected) => {
    expect(listing(src, tgt)).toBe(expected);
  });

  it('lists nothing for a pair the registry does not offer', () => {
    expect(enginesForPair('png', 'docx')).toEqual([]);
    expect(enginesForPair('nope', 'pdf')).toEqual([]);
  });

  it('lists every pair of the registry with ids of the catalogue, one default, first, and the converter only where no engine is required', () => {
    let pairs = 0;
    for (const [src, def] of Object.entries(FORMAT_REGISTRY)) {
      for (const tgt of def.targetFormats) {
        pairs += 1;
        const engines = enginesForPair(src, tgt);
        const ids = engines.map((e) => e.id);
        expect(engines.length, `${src} -> ${tgt}`).toBeGreaterThan(0);
        expect(new Set(ids).size, `${src} -> ${tgt}`).toBe(ids.length);
        expect(ids.every((id) => ENGINE_IDS.includes(id)), `${src} -> ${tgt}`).toBe(true);
        expect(engines.map((e) => e.default), `${src} -> ${tgt}`).toEqual(engines.map((_, i) => i === 0));
        if (requiresNativeEngine(src, tgt)) expect(ids, `${src} -> ${tgt}`).not.toContain('easyconvert');
      }
    }
    expect(pairs).toBeGreaterThan(2000);
  });

  it('refuses easyconvert on keynotes->pdf and keynotes->pptx with EngineNotOfferedError (HTTP 422)', async () => {
    for (const target of ['pdf', 'pptx'] as const) {
      const rejected = resolveEngineChoice('keynotes', target, { engine: 'easyconvert' }, { checkLocalInstall: false });
      await expect(rejected).rejects.toBeInstanceOf(EngineNotOfferedError);
      await expect(rejected).rejects.toMatchObject({ status: 422, refusalCode: 'engine_not_offered', engines: ['libreoffice'] });
    }
  });

  it('requires a native engine for every office alias pair whose canonical format requires one', () => {
    for (const [alias, canonical] of Object.entries(OFFICE_FORMAT_ALIAS)) {
      const def = FORMAT_REGISTRY[alias];
      if (!def) continue;
      for (const tgt of def.targetFormats) {
        if (!requiresNativeEngine(canonical, tgt)) continue;
        expect(requiresNativeEngine(alias, tgt), `${alias} -> ${tgt} (alias of ${canonical})`).toBe(true);
        expect(enginesForPair(alias, tgt).map((e) => e.id), `${alias} -> ${tgt}`).not.toContain('easyconvert');
      }
    }
  });

  it('names each engine once with a display name', () => {
    expect(ENGINE_IDS).toHaveLength(Object.keys(ENGINE_NAMES).length);
    expect(ENGINE_IDS).toEqual(expect.arrayContaining(['easyconvert', 'libreoffice', 'ffmpeg', 'poppler', '7zip', 'ghostscript', 'ghostxps', 'djvulibre', 'calibre', 'librsvg', 'libraw', 'chrome']));
  });
});

describe('the engine named by a result', () => {
  it.each<[string, string, string | undefined, boolean, EngineId]>([
    ['docx', 'pdf', 'native-soffice', true, 'libreoffice'],
    ['html', 'pdf', 'native-chrome', true, 'chrome'],
    ['docx', 'pdf', 'native-soffice-pool', true, 'libreoffice'],
    ['docx', 'jpg', 'native-poppler', true, 'libreoffice'],
    ['docx', 'pdf', 'internal-fallback', true, 'easyconvert'],
    ['pdf', 'png', 'native-poppler', true, 'poppler'],
    ['zip', 'tar', 'native-7z', true, '7zip'],
    ['png', 'jpg', 'internal-fallback', true, 'easyconvert'],
    ['x3f', 'jpg', 'in-process-raw', true, 'easyconvert'],
    // The media converter runs FFmpeg itself, so the in-process result of a media pair is FFmpeg's unless FFmpeg was off.
    ['mp4', 'gif', 'internal-fallback', true, 'ffmpeg'],
    ['mp4', 'gif', 'internal-fallback', false, 'easyconvert'],
    ['wav', 'flac', 'internal-fallback', false, 'easyconvert'],
  ])('%s to %s with %s (FFmpeg on: %s) is %s', (src, tgt, used, ffmpegOn, expected) => {
    expect(engineOfResult(src, tgt, used, ffmpegOn)).toBe(expected);
  });
});

describe('the version of an engine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-registry-'));
  const script = (name: string, body: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(() => resetEngineVersionProbes());

  // The first line each program prints, as the versions of the worker image and of a developer machine print it.
  it.each<[string, EngineId, string, string]>([
    ['SOFFICE_PATH', 'libreoffice', 'echo "LibreOffice 26.8.2.2 680(Build:2)"', '26.8.2.2'],
    ['FFMPEG_PATH', 'ffmpeg', 'echo "ffmpeg version 7.1.1-1 Copyright (c) 2000-2025 the FFmpeg developers"', '7.1.1'],
    ['FFMPEG_PATH', 'ffmpeg', 'echo "ffmpeg version n8.0 Copyright (c) 2000-2025 the FFmpeg developers"', '8.0'],
    ['PDFTOPPM_PATH', 'poppler', 'echo "pdftoppm version 25.03.0" >&2; echo "Copyright 2005-2025 The Poppler Developers" >&2', '25.03.0'],
    ['P7ZIP_PATH', '7zip', 'echo; echo "7-Zip (z) 26.01 (x64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-01-26"', '26.01'],
    ['P7ZIP_PATH', '7zip', 'echo "7-Zip [64] 16.02 : Copyright (c) 1999-2016 Igor Pavlov : 2016-05-21"', '16.02'],
    ['GXPS_PATH', 'ghostxps', 'echo "Usage: gxps [option* file]+..."; echo "Version: 10.05.1"; exit 1', '10.05.1'],
    ['DDJVU_PATH', 'djvulibre', 'echo "DDJVU --- DjVuLibre-3.5.28" >&2; echo "DjVu decompression utility" >&2', '3.5.28'],
    ['EBOOK_CONVERT_PATH', 'calibre', 'echo "ebook-convert (calibre 7.26.0)"', '7.26.0'],
    ['RSVG_CONVERT_PATH', 'librsvg', 'echo "rsvg-convert version 2.60.0"', '2.60.0'],
  ])('reads %s of %s from the program (%s)', async (envVar, engine, body, expected) => {
    const binary = script(`probe-${engine}`, body);
    expect(await withBinaryAt(envVar, binary, () => installedEngineVersion(engine))).toBe(expected);
  });

  it('reads Ghostscript from the gs that sits next to ps2pdf', async () => {
    const gsDir = fs.mkdtempSync(path.join(dir, 'gs-'));
    fs.writeFileSync(path.join(gsDir, 'gs'), '#!/bin/sh\necho 10.05.1\n', { mode: 0o755 });
    const ps2pdf = path.join(gsDir, 'ps2pdf');
    fs.writeFileSync(ps2pdf, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(await withBinaryAt('PS2PDF_PATH', ps2pdf, () => installedEngineVersion('ghostscript'))).toBe('10.05.1');
  });

  it('is the release version for the in-process converter and absent for a program that is not installed', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')) as { version: string };
    expect(await installedEngineVersion('easyconvert')).toBe(pkg.version);
    expect(await withMissingBinary('SOFFICE_PATH', () => installedEngineVersion('libreoffice'))).toBeUndefined();
  });

  it('is absent for a program that prints no version, and is asked again later', async () => {
    const binary = script('probe-silent', 'echo "nothing to see"');
    expect(await withBinaryAt('RSVG_CONVERT_PATH', binary, () => installedEngineVersion('librsvg'))).toBeUndefined();
  });

  it('returns undefined cleanly when a resolved binary vanishes before statSync (TOCTOU)', async () => {
    const binary = script('probe-toctou', 'echo "rsvg-convert version 2.60.0"');
    const originalStatSync = fs.statSync;
    const spy = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (String(target) === binary) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return originalStatSync(target, options as never);
    }) as typeof fs.statSync);
    try {
      expect(await withBinaryAt('RSVG_CONVERT_PATH', binary, () => installedEngineVersion('librsvg'))).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('suppresses a second immediate probe binary execution after failure within FAILED_PROBE_RETRY_MS', async () => {
    const counter = path.join(dir, 'probe-fail-calls');
    const binary = script('probe-fail-counted', `printf '1\\n' >> '${counter}'\nexit 1`);
    const prevConfinement = process.env.SANDBOX_CONFINE_FILES;
    // Counter file lives in suite dir outside workDir: null, which Landlock confinement blocks by design (policy 248).
    process.env.SANDBOX_CONFINE_FILES = 'false';
    try {
      await withBinaryAt('RSVG_CONVERT_PATH', binary, async () => {
        expect(await installedEngineVersion('librsvg')).toBeUndefined();
        expect(await installedEngineVersion('librsvg')).toBeUndefined();
      });
      const calls = fs.readFileSync(counter, 'utf-8').split('\n').filter(Boolean).length;
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(counter, { force: true });
      if (prevConfinement === undefined) delete process.env.SANDBOX_CONFINE_FILES;
      else process.env.SANDBOX_CONFINE_FILES = prevConfinement;
    }
  });

  it('isolates version probe HOME and XDG caches into an ephemeral probe directory and leaves TMPDIR empty', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(dir, 'empty-tmpdir-'));
    const binary = script(
      'probe-libreoffice-xdg',
      [
        'case "$HOME" in */easyconvert-probe-*) ;; *) exit 1 ;; esac',
        'if [ "$TMPDIR" != "$HOME" ] || [ "$XDG_CACHE_HOME" != "$HOME" ] || [ "$XDG_CONFIG_HOME" != "$HOME" ]; then exit 1; fi',
        'mkdir -p "$HOME/.config" "$HOME/.cache/dconf" 2>/dev/null || true',
        'echo "LibreOffice 26.8.2.2"',
      ].join('\n')
    );
    const prevTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot;
    try {
      const version = await withBinaryAt('SOFFICE_PATH', binary, () => installedEngineVersion('libreoffice'));
      expect(version).toBe('26.8.2.2');
      expect(fs.readdirSync(tmpRoot)).toEqual([]);

      resetEngineVersionProbes();
      const failingBinary = script('probe-libreoffice-fail', 'mkdir -p "$HOME/.cache" 2>/dev/null || true; exit 1');
      expect(await withBinaryAt('SOFFICE_PATH', failingBinary, () => installedEngineVersion('libreoffice'))).toBeUndefined();
      expect(fs.readdirSync(tmpRoot)).toEqual([]);

      resetEngineVersionProbes();
      process.env.TMPDIR = path.join(dir, 'missing-tmpdir');
      await expect(withBinaryAt('SOFFICE_PATH', binary, () => installedEngineVersion('libreoffice'))).resolves.toBeUndefined();
    } finally {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
    }
  });

  it('reads LibRaw from the debian package, as its program prints none, and refuses non-files or oversized status files', () => {
    const status = path.join(dir, 'dpkg-status');
    fs.writeFileSync(status, 'Package: libraw23t64\nVersion: 0.21.1-9\n\nPackage: libraw-bin\nStatus: install ok installed\nVersion: 1:0.21.4-2+b1\nArchitecture: arm64\n\nPackage: zlib\nVersion: 1:1.3\n');
    expect(debianPackageVersion('libraw-bin', status)).toBe('0.21.4');
    expect(debianPackageVersion('absent-package', status)).toBeUndefined();
    expect(debianPackageVersion('libraw-bin', path.join(dir, 'no-such-file'))).toBeUndefined();
    expect(debianPackageVersion('libraw-bin', dir)).toBeUndefined();
    const oversized = path.join(dir, 'dpkg-status-oversized');
    fs.writeFileSync(oversized, 'Package: libraw-bin\nVersion: 0.21.4-2\n');
    fs.truncateSync(oversized, 17 * 1024 * 1024);
    expect(debianPackageVersion('libraw-bin', oversized)).toBeUndefined();
  });

  it('lists every engine with its installed state and version default/latest flags', async () => {
    expect(buildEngineVersions(undefined)).toEqual([]);
    expect(buildEngineVersions('')).toEqual([]);
    expect(buildEngineVersions('   ')).toEqual([]);
    expect(buildEngineVersions(' 26.8.3.1 ')).toEqual([{ version: '26.8.3.1', default: true, latest: true }]);
    const engines = await describeEngines();
    expect(engines.map((e) => e.id)).toEqual([...ENGINE_IDS]);
    const builtIn = engines.find((e) => e.id === 'easyconvert');
    expect(builtIn).toMatchObject({
      installed: true,
      name: ENGINE_NAMES.easyconvert,
      versions: [{ version: builtIn?.version, default: true, latest: true }],
    });
    const missing = await withMissingBinary('SOFFICE_PATH', async () => (await describeEngines()).find((e) => e.id === 'libreoffice'));
    expect(missing?.installed).toBe(false);
    expect(missing).not.toHaveProperty('version');
    expect(missing?.versions).toEqual([]);
  });

  it('probes installed engine versions at worker startup with fail-safe isolation and a bounded timeout', async () => {
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const logger = { info: (m: string) => infoLogs.push(m), warn: (m: string) => warnLogs.push(m) };

    const probed: EngineId[] = [];
    const clean = await probeEngineVersionsAtStartup({
      checkInstalled: (id) => id === 'easyconvert' || id === 'libreoffice' || id === 'libraw',
      probeVersion: async (id) => {
        probed.push(id);
        if (id === 'easyconvert') return '0.1.0';
        if (id === 'libreoffice') return '26.8.3.1';
        return '   ';
      },
      logger,
    });
    expect(probed).toEqual(['easyconvert', 'libreoffice', 'libraw']);
    expect(clean.installedCount).toBe(3);
    expect(clean.probedVersionCount).toBe(2);
    expect(clean.missingVersionIds).toEqual(['libraw']);
    expect(clean.failedIds).toEqual([]);
    expect(clean.timedOutIds).toEqual([]);
    expect(clean.timedOut).toBe(false);
    expect(clean.engines.find((e) => e.id === 'libreoffice')).toEqual({
      id: 'libreoffice',
      name: ENGINE_NAMES.libreoffice,
      installed: true,
      version: '26.8.3.1',
      versions: [{ version: '26.8.3.1', default: true, latest: true }],
    });
    expect(clean.engines.find((e) => e.id === 'libraw')?.versions).toEqual([]);
    expect(infoLogs[0]).toContain('libreoffice@26.8.3.1');
    expect(warnLogs).toEqual([]);

    infoLogs.length = 0;
    warnLogs.length = 0;
    const started = Date.now();
    const partial = await probeEngineVersionsAtStartup({
      timeoutMs: 30,
      checkInstalled: (id) => {
        if (id === 'pandoc') throw new Error('broken check');
        return id === 'easyconvert' || id === 'ffmpeg' || id === 'libreoffice';
      },
      probeVersion: async (id) => {
        if (id === 'easyconvert') return '0.1.0';
        if (id === 'ffmpeg') throw new Error('probe crash');
        return new Promise<string | undefined>(() => {});
      },
      logger,
    });
    expect(Date.now() - started).toBeLessThan(STARTUP_PROBE_HANG_GUARD_MS);
    expect(partial.timedOut).toBe(true);
    expect(partial.timedOutIds).toEqual(['libreoffice']);
    expect(partial.failedIds).toEqual(['ffmpeg', 'pandoc']);
    expect(partial.engines.find((e) => e.id === 'easyconvert')?.version).toBe('0.1.0');
    expect(partial.engines.find((e) => e.id === 'pandoc')?.installed).toBe(false);
    expect(warnLogs[0]).toContain('timedOut: libreoffice');
    expect(warnLogs[0]).toContain('failed: ffmpeg, pandoc');

    // An install-check exception alone must still mark the engine failed and emit a warning.
    warnLogs.length = 0;
    const checkOnlyFailure = await probeEngineVersionsAtStartup({
      checkInstalled: (id) => {
        if (id === 'pandoc') throw new Error('EACCES');
        return id === 'easyconvert';
      },
      probeVersion: async () => '0.1.0',
      logger,
    });
    expect(checkOnlyFailure.timedOut).toBe(false);
    expect(checkOnlyFailure.failedIds).toEqual(['pandoc']);
    expect(checkOnlyFailure.engines.find((e) => e.id === 'pandoc')).toMatchObject({
      installed: false,
      versions: [],
    });
    expect(warnLogs).toHaveLength(1);
    expect(warnLogs[0]).toContain('failed: pandoc');

    // Boundary timeout values (0, negative, NaN) clamp cleanly without throwing.
    const clamped = await probeEngineVersionsAtStartup({
      timeoutMs: -5,
      checkInstalled: (id) => id === 'easyconvert',
      probeVersion: async () => '0.1.0',
      logger: { info: () => {}, warn: () => {} },
    });
    expect(clamped.engines.find((e) => e.id === 'easyconvert')?.version).toBe('0.1.0');

    const nanTimeout = await probeEngineVersionsAtStartup({
      timeoutMs: Number.NaN,
      checkInstalled: (id) => id === 'easyconvert',
      probeVersion: async () => '0.1.0',
      logger: { info: () => {}, warn: () => {} },
    });
    expect(nanTimeout.timedOut).toBe(false);
  });

  it('warms the process probe cache during startup probing so later reads avoid re-spawning binaries', async () => {
    const counter = path.join(dir, 'startup-probe-calls');
    const binary = script('probe-startup-rsvg', `printf '1\\n' >> '${counter}'\necho "rsvg-convert version 2.60.0"`);
    const prevConfinement = process.env.SANDBOX_CONFINE_FILES;
    process.env.SANDBOX_CONFINE_FILES = 'false';
    try {
      await withBinaryAt('RSVG_CONVERT_PATH', binary, async () => {
        const report = await probeEngineVersionsAtStartup({
          checkInstalled: (id) => id === 'librsvg',
          logger: { info: () => {}, warn: () => {} },
        });
        expect(report.engines.find((e) => e.id === 'librsvg')?.version).toBe('2.60.0');
        expect(await installedEngineVersion('librsvg')).toBe('2.60.0');
      });
      const calls = fs.readFileSync(counter, 'utf-8').split('\n').filter(Boolean).length;
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(counter, { force: true });
      if (prevConfinement === undefined) delete process.env.SANDBOX_CONFINE_FILES;
      else process.env.SANDBOX_CONFINE_FILES = prevConfinement;
    }
  });
});

describe('a second co-installed engine version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-second-version-'));
  const versionsRoot = path.join(root, 'versions');
  const writeTool = (relative: string, body: string): string => {
    const file = path.join(versionsRoot, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const primary = path.join(root, 'soffice-primary');
  const alternate = writeTool('libreoffice/24.2/soffice', 'echo "LibreOffice 24.2.7.2 420(Build:2)"');
  writeTool('libreoffice/26.8/soffice', 'echo "LibreOffice 26.8.3.1 680(Build:1)"');
  const ffmpegPrimary = path.join(root, 'ffmpeg-primary');
  const ffmpegAlternate = writeTool('ffmpeg/old/ffmpeg', 'echo "ffmpeg version 6.1.1 Copyright"');
  writeTool('ffmpeg/old/ffprobe', 'echo "ffprobe version 6.1.1 Copyright"');
  fs.writeFileSync(primary, '#!/bin/sh\necho "LibreOffice 26.8.3.1 680(Build:1)"\n', { mode: 0o755 });
  fs.writeFileSync(ffmpegPrimary, '#!/bin/sh\necho "ffmpeg version 7.1.1 Copyright"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(versionsRoot, 'libreoffice', 'empty'), { recursive: true });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  afterEach(() => resetEngineVersionProbes());

  it('lists both versions newest first with default on the primary and latest on the newest', async () => {
    const versions = await withBinaryAt('SOFFICE_PATH', primary, () =>
      installedEngineVersions('libreoffice', { versionsRoot })
    );
    expect(versions).toEqual([
      { version: '26.8.3.1', default: true, latest: true },
      { version: '24.2.7.2', default: false, latest: false },
    ]);

    expect(
      buildEngineVersions([
        { version: '24.2.7.2', default: true, latest: false },
        { version: '26.8.3.1', default: false, latest: true },
      ])
    ).toEqual([
      { version: '24.2.7.2', default: true, latest: false },
      { version: '26.8.3.1', default: false, latest: true },
    ]);

    const engines = await withBinaryAt('SOFFICE_PATH', primary, () => describeEngines({ versionsRoot }));
    expect(engines.find((entry) => entry.id === 'libreoffice')).toMatchObject({
      installed: true,
      version: '26.8.3.1',
      versions: [
        { version: '26.8.3.1', default: true, latest: true },
        { version: '24.2.7.2', default: false, latest: false },
      ],
    });
  });

  it('marks the newer alternate latest while the older primary stays default, and selects the requested version', async () => {
    const olderPrimary = path.join(root, 'soffice-older');
    fs.writeFileSync(olderPrimary, '#!/bin/sh\necho "LibreOffice 24.2.7.2 420(Build:2)"\n', { mode: 0o755 });
    const versions = await withBinaryAt('SOFFICE_PATH', olderPrimary, () =>
      installedEngineVersions('libreoffice', { versionsRoot })
    );
    expect(versions).toEqual([
      { version: '26.8.3.1', default: false, latest: true },
      { version: '24.2.7.2', default: true, latest: false },
    ]);

    const newerPrimary = path.join(root, 'soffice-newer');
    await withBinaryAt('SOFFICE_PATH', newerPrimary, async () => {
      // The newer primary is a fresh file, so restore its script before probing.
      fs.writeFileSync(newerPrimary, '#!/bin/sh\necho "LibreOffice 26.8.3.1 680(Build:1)"\n', { mode: 0o755 });
      const choice = await resolveEngineChoice(
        'docx',
        'pdf',
        { engine: 'libreoffice', engineVersion: '24.2.7.2' },
        { versionsRoot }
      );
      expect(choice).toMatchObject({ engine: 'libreoffice', version: '24.2.7.2' });
      expect(choice?.binaryOverrides).toEqual({ SOFFICE_PATH: alternate });
      expect(withBinaryOverrides(choice?.binaryOverrides, () => resolveBinaryFor('soffice'))).toBe(alternate);
      const defaultChoice = await resolveEngineChoice(
        'docx',
        'pdf',
        { engine: 'libreoffice', engineVersion: '26.8.3.1' },
        { versionsRoot }
      );
      expect(defaultChoice).toEqual({ engine: 'libreoffice', version: '26.8.3.1' });
      expect(await resolveEngineChoice('docx', 'pdf', { engine: 'libreoffice' }, { versionsRoot })).toEqual({
        engine: 'libreoffice',
      });
      await expect(
        resolveEngineChoice('docx', 'pdf', { engine: 'libreoffice', engineVersion: '99.0.0' }, { versionsRoot })
      ).rejects.toMatchObject({
        name: 'EngineVersionNotOfferedError',
        installedVersion: '26.8.3.1',
        message: expect.stringContaining('24.2.7.2'),
      });
    });
  });

  it('maps every program of the version directory and isolates overrides between concurrent conversions', async () => {
    const choice = await withBinaryAt('FFMPEG_PATH', ffmpegPrimary, async () => {
      const versions = await installedEngineVersions('ffmpeg', { versionsRoot });
      expect(versions).toEqual([
        { version: '7.1.1', default: true, latest: true },
        { version: '6.1.1', default: false, latest: false },
      ]);
      return resolveEngineChoice('wav', 'flac', { engine: 'ffmpeg', engineVersion: '6.1.1' }, { versionsRoot });
    });
    expect(choice?.binaryOverrides).toEqual({
      FFMPEG_PATH: ffmpegAlternate,
      FFPROBE_PATH: path.join(versionsRoot, 'ffmpeg', 'old', 'ffprobe'),
    });
    const nested = await Promise.all([
      withBinaryOverrides(choice?.binaryOverrides, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [resolveBinaryFor('ffmpeg'), resolveBinaryFor('ffprobe')];
      }),
      withBinaryAt('FFMPEG_PATH', ffmpegPrimary, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [resolveBinaryFor('ffmpeg'), resolveBinaryFor('ffprobe')];
      }),
    ]);
    expect(nested[0]).toEqual([ffmpegAlternate, path.join(versionsRoot, 'ffmpeg', 'old', 'ffprobe')]);
    expect(nested[1][0]).toBe(ffmpegPrimary);
  });
});

describe('the choice of an engine for a pair', () => {
  beforeAll(() => resetEngineVersionProbes());
  const rejection = async (promise: Promise<unknown>): Promise<unknown> => promise.then(() => undefined, (err: unknown) => err);

  it('is nothing when the request names no engine and no version', async () => {
    expect(await resolveEngineChoice('docx', 'pdf', {})).toBeUndefined();
  });

  it('accepts an engine the pair lists', async () => {
    expect(await resolveEngineChoice('png', 'jpg', { engine: 'easyconvert' })).toEqual({ engine: 'easyconvert' });
  });

  it('accepts the installed version of the engine, and refuses any other with the installed one named', async () => {
    const installed = await installedEngineVersion('easyconvert');
    expect(await resolveEngineChoice('png', 'jpg', { engine: 'easyconvert', engineVersion: installed })).toMatchObject({ engine: 'easyconvert' });
    const err = await rejection(resolveEngineChoice('png', 'jpg', { engine: 'easyconvert', engineVersion: '99.0.0' }));
    expect(err).toBeInstanceOf(EngineVersionNotOfferedError);
    expect(typedFailureOf(err)).toEqual({ status: 422, code: 'engine_version_unavailable' });
    expect((err as EngineVersionNotOfferedError).installedVersion).toBe(installed);
    expect((err as Error).message).toContain(installed);
  });

  it('refuses an engine the pair does not list with the engines it does, the default first', async () => {
    const err = await rejection(resolveEngineChoice('png', 'jpg', { engine: 'libreoffice' }));
    expect(err).toBeInstanceOf(EngineNotOfferedError);
    expect(typedFailureOf(err)).toEqual({ status: 422, code: 'engine_not_offered' });
    expect((err as EngineNotOfferedError).engines).toEqual(['easyconvert']);
    expect((err as Error).message).toContain('easyconvert');
    const office = await rejection(resolveEngineChoice('docx', 'pdf', { engine: 'ffmpeg' }));
    expect((office as EngineNotOfferedError).engines).toEqual(['libreoffice', 'easyconvert']);
  });

  it('refuses an engine id nobody knows, and a version without an engine', async () => {
    const unknown = await rejection(resolveEngineChoice('docx', 'pdf', { engine: 'word' }));
    expect(unknown).toBeInstanceOf(EngineNotOfferedError);
    expect((unknown as EngineNotOfferedError).engines).toEqual(['libreoffice', 'easyconvert']);
    expect((unknown as Error).message).toContain("'word'");
    const bare = await rejection(resolveEngineChoice('docx', 'pdf', { engineVersion: '1.0' }));
    expect(typedFailureOf(bare)).toEqual({ status: 422, code: 'engine_not_offered' });
    expect((bare as EngineNotOfferedError).engines).toEqual(['libreoffice', 'easyconvert']);
  });

  it('answers the missing-tool refusal for a listed engine whose program is not installed', async () => {
    const err = await withMissingBinary('SOFFICE_PATH', () => rejection(resolveEngineChoice('docx', 'pdf', { engine: 'libreoffice' })));
    expect(err).toBeInstanceOf(EngineUnavailableError);
    expect(typedFailureOf(err)).toEqual({ status: 503, code: 'engine_unavailable' });
  });

  it('puts the engines of a refusal in the problem fields of the error class', async () => {
    const err = await rejection(resolveEngineChoice('png', 'jpg', { engine: 'ffmpeg' }));
    expect((err as EngineNotOfferedError).problemExtensions).toEqual({ engines: ['easyconvert'] });
  });
});
