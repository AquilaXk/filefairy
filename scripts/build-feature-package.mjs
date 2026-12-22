#!/usr/bin/env node
/**
 * Builds one or all standalone feature packages under `packages/` into self-contained
 * dual CJS + ESM distributions with verified, self-contained TypeScript declarations.
 *
 * Usage:
 *   node scripts/build-feature-package.mjs <package-dir-name>
 *   node scripts/build-feature-package.mjs --all
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const ts = require('typescript');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(ROOT, 'packages');
const INTERNAL_ENTRY = path.join(PACKAGES_DIR, 'internal', 'src', 'index.ts');
const WORKSPACE_ALIAS = { 'filefairy-internal': INTERNAL_ENTRY };

export const FEATURE_PACKAGES = [
  { dir: 'filefairy-archive', platform: 'node' },
  { dir: 'filefairy-format-signatures', platform: 'node' },
  { dir: 'filefairy-mcp', platform: 'node' },
  { dir: 'filefairy-subtitles', platform: 'neutral' },
];

const PACKAGE_BY_DIR = new Map(FEATURE_PACKAGES.map((spec) => [spec.dir, spec]));
const FORBIDDEN_DTS_IMPORT = /(?:from\s+['"]\.|import\(\s*['"]\.|\/\/\/\s*<reference|src\/lib\/)/;
/** App-level subtrees and heavy server/web dependencies that standalone feature packages must never pull into their compile graph. */
const FORBIDDEN_GRAPH_SEGMENTS = [
  'src/lib/',
  'src/lib/types.ts',
  'src/lib/jobs/',
  'src/lib/queue/',
  'src/app/',
  'src/components/',
  'src/worker/',
  'node_modules/next/',
  'node_modules/pdfjs-dist/',
  'node_modules/ioredis/',
];

function formatDiagnostics(diagnostics) {
  return diagnostics
    .map((diag) => {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
      if (!diag.file || diag.start === undefined) return msg;
      const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
      const rel = path.relative(ROOT, diag.file.fileName);
      return `${rel}:${line + 1}:${character + 1} - error TS${diag.code}: ${msg}`;
    })
    .join('\n');
}

function emitSelfContainedDeclaration(pkgDir, entryAbs, distDir) {
  const tsconfigPath = path.join(pkgDir, 'tsconfig.json');
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(formatDiagnostics([configFile.error]));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, pkgDir);
  if (parsed.errors.length > 0) {
    throw new Error(formatDiagnostics(parsed.errors));
  }

  const options = {
    ...parsed.options,
    declaration: true,
    declarationMap: false,
    emitDeclarationOnly: true,
    noEmit: false,
    outDir: distDir,
  };
  const program = ts.createProgram([entryAbs], options);
  const leakedFiles = program
    .getSourceFiles()
    .map((sf) => path.relative(ROOT, sf.fileName).replace(/\\/g, '/'))
    .filter((rel) => FORBIDDEN_GRAPH_SEGMENTS.some((seg) => rel === seg || rel.includes(seg)));
  if (leakedFiles.length > 0) {
    throw new Error(
      `Standalone package ${path.basename(pkgDir)} pulled forbidden monorepo/app modules into its TypeScript program: ${leakedFiles.slice(0, 5).join(', ')}`
    );
  }
  const preEmitDiagnostics = ts.getPreEmitDiagnostics(program);
  if (preEmitDiagnostics.length > 0) {
    throw new Error(`TypeScript check failed:\n${formatDiagnostics(preEmitDiagnostics)}`);
  }

  const entrySource = program.getSourceFile(entryAbs);
  if (!entrySource) {
    throw new Error(`Could not load entry source file: ${entryAbs}`);
  }

  let emittedDts = null;
  const emitResult = program.emit(
    entrySource,
    (fileName, content) => {
      if (fileName.endsWith('.d.ts')) {
        emittedDts = content;
      }
    },
    undefined,
    true
  );

  if (emitResult.diagnostics.length > 0) {
    throw new Error(`Declaration emit failed:\n${formatDiagnostics(emitResult.diagnostics)}`);
  }
  if (typeof emittedDts !== 'string' || emittedDts.trim().length === 0) {
    throw new Error(`Declaration emit produced no .d.ts output for ${entryAbs}`);
  }
  if (FORBIDDEN_DTS_IMPORT.test(emittedDts)) {
    throw new Error(
      `Emitted declaration for ${path.basename(pkgDir)} leaks relative monorepo imports; keep public API types self-contained.`
    );
  }

  const dtsPath = path.join(distDir, 'index.d.ts');
  const dmtsPath = path.join(distDir, 'index.d.mts');
  fs.writeFileSync(dtsPath, emittedDts, 'utf8');
  fs.writeFileSync(dmtsPath, emittedDts, 'utf8');
}

function assertDeclaredOutputsExist(pkgDir, pkg) {
  const required = [
    pkg.main,
    pkg.module,
    pkg.types,
    pkg.exports?.['.']?.import?.default,
    pkg.exports?.['.']?.import?.types,
    pkg.exports?.['.']?.require?.default,
    pkg.exports?.['.']?.require?.types,
  ];
  for (const rel of required) {
    if (typeof rel !== 'string' || rel.trim() === '') {
      throw new Error(`${pkg.name}: missing declared export path in package.json`);
    }
    const abs = path.join(pkgDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`${pkg.name}: expected built artifact is missing: ${rel}`);
    }
  }
}

export async function buildFeaturePackage(dirName) {
  const spec = PACKAGE_BY_DIR.get(dirName);
  if (!spec) {
    throw new Error(`Unknown feature package "${dirName}". Expected one of: ${FEATURE_PACKAGES.map((p) => p.dir).join(', ')}`);
  }

  const pkgDir = path.join(PACKAGES_DIR, dirName);
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const entryAbs = path.join(pkgDir, 'src', 'index.ts');
  const distDir = path.join(pkgDir, 'dist');

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const external = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})];

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  const commonBuild = {
    entryPoints: [entryAbs],
    bundle: true,
    platform: spec.platform,
    target: 'node24',
    sourcemap: false,
    legalComments: 'inline',
    alias: WORKSPACE_ALIAS,
    external: spec.platform === 'node' ? [...external, 'node:*'] : external,
  };

  await esbuild.build({
    ...commonBuild,
    format: 'cjs',
    outfile: path.join(distDir, 'index.js'),
  });

  await esbuild.build({
    ...commonBuild,
    format: 'esm',
    outfile: path.join(distDir, 'index.mjs'),
  });

  emitSelfContainedDeclaration(pkgDir, entryAbs, distDir);
  assertDeclaredOutputsExist(pkgDir, pkg);

  const cjsSize = fs.statSync(path.join(distDir, 'index.js')).size;
  const esmSize = fs.statSync(path.join(distDir, 'index.mjs')).size;
  const dtsSize = fs.statSync(path.join(distDir, 'index.d.ts')).size;
  console.log(
    `build-feature-package: ${pkg.name}@${pkg.version} built (cjs=${cjsSize}B, esm=${esmSize}B, dts=${dtsSize}B)`
  );
}

async function main(argv) {
  if (argv.length !== 1) {
    console.error('Usage: node scripts/build-feature-package.mjs <package-dir-name|--all>');
    process.exitCode = 2;
    return;
  }
  const targets = argv[0] === '--all' ? FEATURE_PACKAGES.map((spec) => spec.dir) : [argv[0]];
  for (const dirName of targets) {
    await buildFeaturePackage(dirName);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`build-feature-package: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
