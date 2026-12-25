import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  classifySemverChanges,
  diffPackageSnapshots,
  extractAllPackageSnapshots,
  isCompatibleSignatureChange,
  SNAPSHOT_RELATIVE_PATH,
  type ApiSnapshotDocument,
  type PackageApiSnapshot,
} from '../scripts/guard-api-surface';
import {
  checkChangelog,
  checkNodeEngineSupport,
  checkSideEffects,
  supportsNode20Lts,
  verifySdkPublishMetadata,
} from '../scripts/verify-sdk-publish.mjs';

const ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticDoc(overrides: Partial<PackageApiSnapshot> = {}): ApiSnapshotDocument {
  const pkg: PackageApiSnapshot = {
    name: 'filefairy-sample',
    version: '1.0.1',
    exportsField: {
      '.': {
        import: { default: './dist/index.mjs', types: './dist/index.d.mts' },
        require: { default: './dist/index.js', types: './dist/index.d.ts' },
      },
    },
    binField: { 'filefairy-sample': './bin/sample.mjs' },
    symbols: {
      SampleClient: {
        kind: 'class',
        deprecated: false,
        signature: 'class SampleClient',
        members: {
          '<new>': {
            kind: 'constructor',
            static: true,
            deprecated: false,
            signature: 'new (apiKey: string): SampleClient',
          },
          convert: {
            kind: 'method',
            deprecated: false,
            signature: '(input: Uint8Array, format: string): Promise<Uint8Array>',
          },
          'static.verify': {
            kind: 'method',
            static: true,
            deprecated: false,
            signature: '(payload: string, sig: string): Promise<boolean>',
          },
        },
      },
      LegacyClient: {
        kind: 'value+type',
        deprecated: false,
        signature: 'value+type LegacyClient',
      },
      SampleOptions: {
        kind: 'interface',
        deprecated: false,
        signature: 'interface SampleOptions',
        members: {
          timeoutMs: {
            kind: 'property',
            optional: true,
            deprecated: false,
            signature: 'number | undefined',
          },
        },
      },
      parseValue: {
        kind: 'function',
        deprecated: false,
        signature: '(raw: string) => number',
      },
    },
    openApiSummary: {
      paths: ['/api/formats', '/api/v1/convert', '/api/v1/jobs'],
      schemas: ['JobRecord', 'ProblemDetails'],
    },
    mcpTools: ['convert_file', 'list_formats'],
    ...overrides,
  };
  return {
    schemaVersion: 1,
    packages: {
      'packages/filefairy-sample': pkg,
    },
  };
}

function cloneDoc(doc: ApiSnapshotDocument): ApiSnapshotDocument {
  return JSON.parse(JSON.stringify(doc)) as ApiSnapshotDocument;
}

describe('public API surface snapshot guard', () => {
  it('matches the committed snapshot across all six publishable npm packages with zero .d.ts drift', () => {
    const snapshotPath = path.join(ROOT, SNAPSHOT_RELATIVE_PATH);
    expect(fs.existsSync(snapshotPath), `${SNAPSHOT_RELATIVE_PATH} must exist`).toBe(true);
    const committed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as ApiSnapshotDocument;
    const { document: live, dtsDriftErrors } = extractAllPackageSnapshots(ROOT);

    expect(dtsDriftErrors).toEqual([]);
    expect(live).toEqual(committed);
    expect(Object.keys(live.packages).sort()).toEqual([
      'packages/filefairy-archive',
      'packages/filefairy-format-signatures',
      'packages/filefairy-mcp',
      'packages/filefairy-subtitles',
      'sdk/cli',
      'sdk/typescript',
    ]);

    const mcp = live.packages['packages/filefairy-mcp'];
    expect(mcp.mcpTools).toEqual(
      expect.arrayContaining(['list_formats', 'convert_file', 'create_job', 'get_job', 'wait_for_job', 'list_jobs', 'cancel_job', 'download_result'])
    );
    expect(mcp.mcpTools).toHaveLength(8);

    const sdk = live.packages['sdk/typescript'];
    expect(sdk.openApiSummary?.paths.length).toBeGreaterThan(20);
    expect(sdk.openApiSummary?.schemas.length).toBeGreaterThan(50);
    expect(sdk.symbols.EasyConvertClient?.deprecated).toBe(true);
    expect(sdk.symbols.EasyConvertApiError?.deprecated).toBe(true);
    expect(sdk.symbols.EasyConvertClientConfig?.deprecated).toBe(true);
    expect(sdk.symbols.FileFairyClient?.members?.['static.verifyWebhookSignature']).toBeDefined();
  }, 30_000);

  it('recognizes strictly trailing optional parameters as compatible signature extensions', () => {
    expect(isCompatibleSignatureChange('(raw: string) => number', '(raw: string, fallback?: number) => number')).toBe(true);
    expect(isCompatibleSignatureChange('(a: string): void', '(a: string, b?: number, ...rest: string[]): void')).toBe(true);
    expect(isCompatibleSignatureChange('(argv) => unknown', '(argv, io?) => unknown')).toBe(true);

    expect(isCompatibleSignatureChange('(raw: string) => number', '(raw: string, required: number) => number')).toBe(false);
    expect(isCompatibleSignatureChange('(raw: string) => number', '(raw: number) => number')).toBe(false);
    expect(isCompatibleSignatureChange('(raw: string) => number', '(raw: string) => string')).toBe(false);
    expect(isCompatibleSignatureChange('(a: string, b?: number) => void', '(a: string) => void')).toBe(false);

    // Additive optional properties and string-literal union widenings on object types are compatible
    expect(
      isCompatibleSignatureChange(
        '{ quality?: number; scopes?: ("read" | "write")[]; } | undefined',
        '{ quality?: number; customFonts?: string[]; scopes?: ("read" | "write" | "admin")[]; } | undefined'
      )
    ).toBe(true);
    // Removing properties, adding required properties, or narrowing literal unions stay breaking
    expect(isCompatibleSignatureChange('{ quality?: number; }', '{ quality?: number; requiredFlag: boolean; }')).toBe(false);
    expect(isCompatibleSignatureChange('{ quality?: number; dpi?: number; }', '{ quality?: number; }')).toBe(false);
    expect(isCompatibleSignatureChange('{ quality?: number; }', '{ quality: number; }')).toBe(false);
    expect(isCompatibleSignatureChange('{ scopes?: ("read" | "write")[]; }', '{ scopes?: ("read")[]; }')).toBe(false);
  });

  describe('SemVer breaking change classification', () => {
    const breakingCases: Array<[string, string, (head: PackageApiSnapshot) => void]> = [
      [
        'removed export',
        'removed-export',
        (head) => {
          delete head.symbols.parseValue;
        },
      ],
      [
        'value+type downgraded to type-only',
        'downgraded-value-to-type',
        (head) => {
          head.symbols.LegacyClient.kind = 'type';
        },
      ],
      [
        'removed class member',
        'removed-member',
        (head) => {
          delete head.symbols.SampleClient.members?.convert;
        },
      ],
      [
        'optional interface member made required',
        'member-made-required',
        (head) => {
          if (head.symbols.SampleOptions.members?.timeoutMs) {
            delete head.symbols.SampleOptions.members.timeoutMs.optional;
          }
        },
      ],
      [
        'removed exports subpath',
        'removed-export-subpath',
        (head) => {
          head.exportsField = {};
        },
      ],
      [
        'removed bin command',
        'removed-bin-command',
        (head) => {
          head.binField = {};
        },
      ],
      [
        'removed MCP tool',
        'removed-mcp-tool',
        (head) => {
          head.mcpTools = ['convert_file'];
        },
      ],
      [
        'removed OpenAPI path',
        'removed-openapi-path',
        (head) => {
          if (head.openApiSummary) {
            head.openApiSummary.paths = ['/api/formats', '/api/v1/convert'];
          }
        },
      ],
      [
        'removed OpenAPI schema',
        'removed-openapi-schema',
        (head) => {
          if (head.openApiSummary) {
            head.openApiSummary.schemas = ['JobRecord'];
          }
        },
      ],
      [
        'incompatible function signature change',
        'incompatible-signature',
        (head) => {
          head.symbols.parseValue.signature = '(raw: string, requiredFlag: boolean) => number';
        },
      ],
      [
        'incompatible member signature change',
        'incompatible-member-signature',
        (head) => {
          if (head.symbols.SampleClient.members?.convert) {
            head.symbols.SampleClient.members.convert.signature = '(input: Uint8Array, format: string): Promise<string>';
          }
        },
      ],
    ];

    it.each(breakingCases)('rejects %s on 1.x and allows it on 2.0.0', (_label, expectedCode, mutate) => {
      const base = makeSyntheticDoc();
      const head1x = cloneDoc(base);
      head1x.packages['packages/filefairy-sample'].version = '1.1.0';
      mutate(head1x.packages['packages/filefairy-sample']);

      const diff1x = diffPackageSnapshots(base, head1x);
      expect(diff1x[0].breaking.map((c) => c.code)).toContain(expectedCode);

      const res1x = classifySemverChanges(base, head1x);
      expect(res1x.ok).toBe(false);
      expect(res1x.violations.some((v) => v.includes(expectedCode))).toBe(true);

      const head2x = cloneDoc(head1x);
      head2x.packages['packages/filefairy-sample'].version = '2.0.0';
      const res2x = classifySemverChanges(base, head2x);
      expect(res2x.ok, res2x.violations.join('\n')).toBe(true);
    });
  });

  it('allows additive exports, optional params, and @deprecated markers on 1.x and enforces minor bump in strictRelease mode', () => {
    const base = makeSyntheticDoc();
    const head = cloneDoc(base);
    const pkg = head.packages['packages/filefairy-sample'];
    pkg.symbols.LegacyClient.deprecated = true;
    pkg.symbols.parseValue.signature = '(raw: string, radix?: number) => number';
    pkg.symbols.newHelper = {
      kind: 'function',
      deprecated: false,
      signature: '(value: number) => string',
    };
    pkg.mcpTools = ['convert_file', 'get_usage', 'list_formats'];

    // Default (main push) allows additive/deprecation changes without forcing a version bump on every commit.
    const defaultCheck = classifySemverChanges(base, head);
    expect(defaultCheck.ok, defaultCheck.violations.join('\n')).toBe(true);
    expect(defaultCheck.packageDiffs[0].breaking).toEqual([]);
    expect(defaultCheck.packageDiffs[0].additive.map((c) => c.code)).toEqual(
      expect.arrayContaining(['added-export', 'extended-signature', 'added-mcp-tool'])
    );
    expect(defaultCheck.packageDiffs[0].compatible.map((c) => c.code)).toContain('deprecated-export');

    // strictRelease (tag/publish) requires at least a minor bump for additive changes.
    pkg.version = '1.0.2';
    const strictPatch = classifySemverChanges(base, head, { strictRelease: true });
    expect(strictPatch.ok).toBe(false);

    pkg.version = '1.1.0';
    const strictMinor = classifySemverChanges(base, head, { strictRelease: true });
    expect(strictMinor.ok, strictMinor.violations.join('\n')).toBe(true);
  });
});

describe('verify-sdk-publish metadata guards (Node 20 LTS engines, sideEffects, CHANGELOG)', () => {
  it('validates Node 20 LTS floor support accurately', () => {
    expect(supportsNode20Lts('>=20.0.0')).toBe(true);
    expect(supportsNode20Lts('>=20')).toBe(true);
    expect(supportsNode20Lts('>=18.0.0')).toBe(true);
    expect(supportsNode20Lts('^20.0.0 || >=22.0.0')).toBe(true);

    expect(supportsNode20Lts('>=24.0.0')).toBe(false);
    expect(supportsNode20Lts('>=22.0.0')).toBe(false);
    expect(supportsNode20Lts('>=20.15.0')).toBe(false);
    expect(supportsNode20Lts('^20.15.0 || >=22.2.0')).toBe(false);
    expect(supportsNode20Lts(undefined)).toBe(false);
    expect(supportsNode20Lts('')).toBe(false);

    const errors: string[] = [];
    checkNodeEngineSupport('sdk/typescript/package.json', '>=24.0.0', errors);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Node 20 LTS');
  });

  it('enforces explicit sideEffects declarations for library and bin-bearing packages', () => {
    const libOk: string[] = [];
    checkSideEffects('packages/lib/package.json', { sideEffects: false }, { hasBin: false }, libOk);
    expect(libOk).toEqual([]);

    const libMissing: string[] = [];
    checkSideEffects('packages/lib/package.json', {}, { hasBin: false }, libMissing);
    expect(libMissing).toHaveLength(1);

    const binOkFalse: string[] = [];
    checkSideEffects('sdk/cli/package.json', { sideEffects: false }, { hasBin: true }, binOkFalse);
    expect(binOkFalse).toEqual([]);

    const binOkArray: string[] = [];
    checkSideEffects('sdk/cli/package.json', { sideEffects: ['./bin/filefairy.mjs'] }, { hasBin: true }, binOkArray);
    expect(binOkArray).toEqual([]);

    const binBadArray: string[] = [];
    checkSideEffects('sdk/cli/package.json', { sideEffects: ['./src/cli.mjs'] }, { hasBin: true }, binBadArray);
    expect(binBadArray).toHaveLength(1);
  });

  it('enforces Keep a Changelog structure and a non-empty current-version section', () => {
    const root = makeTempDir('ff-changelog-');
    const pkgDir = 'packages/sample';
    fs.mkdirSync(path.join(root, pkgDir), { recursive: true });

    const missingErrors: string[] = [];
    checkChangelog(pkgDir, '1.0.0', missingErrors, root);
    expect(missingErrors[0]).toContain('missing CHANGELOG.md');

    fs.writeFileSync(
      path.join(root, pkgDir, 'CHANGELOG.md'),
      '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-12-21\n\n### Added\n\n- Initial release.\n',
      'utf8'
    );
    const okErrors: string[] = [];
    checkChangelog(pkgDir, '1.0.0', okErrors, root);
    expect(okErrors).toEqual([]);

    const wrongVersionErrors: string[] = [];
    checkChangelog(pkgDir, '1.1.0', wrongVersionErrors, root);
    expect(wrongVersionErrors[0]).toContain('missing "## [1.1.0] - YYYY-MM-DD"');

    fs.writeFileSync(
      path.join(root, pkgDir, 'CHANGELOG.md'),
      '# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-12-21\n\n### Added\n\n',
      'utf8'
    );
    const emptySectionErrors: string[] = [];
    checkChangelog(pkgDir, '1.0.0', emptySectionErrors, root);
    expect(emptySectionErrors[0]).toContain('at least one "- " bullet item');
  });

  it('validates a complete synthetic monorepo workspace with verifySdkPublishMetadata', () => {
    const root = makeTempDir('ff-publish-meta-');
    const repoUrl = 'git+https://github.com/AquilaXk/filefairy.git';
    const publishConfig = { access: 'public', provenance: true, registry: 'https://registry.npmjs.org/' };
    const makeChangelog = (version: string) =>
      `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-12-21\n\n### Added\n\n- Initial release.\n`;

    const writeNpmPkg = (
      relDir: string,
      opts: {
        name: string;
        version: string;
        files: string[];
        staticPaths: string[];
        sideEffects: false | string[];
      }
    ) => {
      fs.mkdirSync(path.join(root, relDir), { recursive: true });
      fs.writeFileSync(
        path.join(root, relDir, 'package.json'),
        JSON.stringify({
          name: opts.name,
          version: opts.version,
          license: 'Apache-2.0',
          engines: { node: '>=20.0.0' },
          sideEffects: opts.sideEffects,
          files: opts.files,
          publishConfig,
          repository: { type: 'git', url: repoUrl, directory: relDir },
        }),
        'utf8'
      );
      for (const rel of opts.staticPaths) {
        const target = path.join(root, relDir, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, rel === 'CHANGELOG.md' ? makeChangelog(opts.version) : 'ok\n', 'utf8');
      }
    };

    writeNpmPkg('sdk/typescript', {
      name: 'filefairy-sdk',
      version: '1.0.1',
      files: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      staticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      sideEffects: false,
    });
    writeNpmPkg('sdk/cli', {
      name: 'filefairy-cli',
      version: '1.0.1',
      files: ['bin', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      staticPaths: ['bin/filefairy.mjs', 'src/cli.mjs', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      sideEffects: ['./bin/filefairy.mjs'],
    });
    writeNpmPkg('packages/filefairy-archive', {
      name: 'filefairy-archive',
      version: '1.0.0',
      files: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE'],
      staticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE'],
      sideEffects: false,
    });
    writeNpmPkg('packages/filefairy-format-signatures', {
      name: 'filefairy-format-signatures',
      version: '1.0.0',
      files: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      staticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      sideEffects: false,
    });
    writeNpmPkg('packages/filefairy-mcp', {
      name: 'filefairy-mcp',
      version: '1.0.0',
      files: ['bin', 'dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      staticPaths: ['bin/filefairy-mcp.mjs', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      sideEffects: ['./bin/filefairy-mcp.mjs'],
    });
    writeNpmPkg('packages/filefairy-subtitles', {
      name: 'filefairy-subtitles',
      version: '1.0.0',
      files: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      staticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      sideEffects: false,
    });

    fs.mkdirSync(path.join(root, 'sdk/python/filefairy'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'sdk/python/pyproject.toml'),
      [
        '[project]',
        'name = "filefairy-sdk"',
        'version = "1.0.1"',
        'classifiers = ["License :: OSI Approved :: Apache Software License"]',
        '[project.urls]',
        'Repository = "https://github.com/AquilaXk/filefairy"',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(path.join(root, 'sdk/python/filefairy/__init__.py'), '__version__ = "1.0.1"\n', 'utf8');
    fs.writeFileSync(path.join(root, 'sdk/python/README.md'), '# SDK\n', 'utf8');
    fs.writeFileSync(path.join(root, 'sdk/python/CHANGELOG.md'), makeChangelog('1.0.1'), 'utf8');
    fs.writeFileSync(path.join(root, 'sdk/python/LICENSE'), 'Apache-2.0\n', 'utf8');
    fs.writeFileSync(path.join(root, 'sdk/python/filefairy/py.typed'), '', 'utf8');

    const ok = verifySdkPublishMetadata(null, root);
    expect(ok.ok, ok.errors.join('\n')).toBe(true);
    expect(ok.version).toBe('1.0.1');
    expect(ok.featurePackagesVersion).toBe('1.0.0');

    const tagOk = verifySdkPublishMetadata('packages-v1.0.0', root);
    expect(tagOk.ok, tagOk.errors.join('\n')).toBe(true);

    // Removing sdk/python/CHANGELOG.md must fail closed.
    fs.rmSync(path.join(root, 'sdk/python/CHANGELOG.md'));
    const failed = verifySdkPublishMetadata(null, root);
    expect(failed.ok).toBe(false);
    expect(failed.errors.some((e: string) => e.includes('sdk/python/CHANGELOG.md'))).toBe(true);
  });
});
