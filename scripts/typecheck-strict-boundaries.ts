import path from 'node:path';
import ts from 'typescript';

/**
 * Enforces `noUncheckedIndexedAccess: true` over the boundary directories configured in `tsconfig.strict-ui.json`
 * (`src/app`, `src/components`, `src/hooks`, `src/i18n`, `src/worker`, `src/middleware.ts`, `src/lib/http`,
 * `packages/filefairy-mcp`, `packages/filefairy-subtitles`), ignoring diagnostics originating solely inside
 * transitively imported legacy `src/lib/` codec files that are not yet migrated.
 */
function main(): number {
  const rootDir = path.resolve(__dirname, '..');
  const configPath = path.join(rootDir, 'tsconfig.strict-ui.json');
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    console.error(ts.formatDiagnostic(readResult.error, formatHost(rootDir)));
    return 1;
  }

  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, rootDir, undefined, configPath);
  if (parsed.errors.length > 0) {
    console.error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, formatHost(rootDir)));
    return 1;
  }

  const boundaryFiles = new Set(parsed.fileNames.map((fileName) => path.resolve(fileName)));
  if (boundaryFiles.size === 0) {
    console.error('[FAIL] tsconfig.strict-ui.json matched 0 boundary files.');
    return 1;
  }

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });

  const diagnostics = ts.getPreEmitDiagnostics(program).filter((diag) => {
    if (!diag.file) return true;
    return boundaryFiles.has(path.resolve(diag.file.fileName));
  });

  if (diagnostics.length > 0) {
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost(rootDir)));
    console.error(`[FAIL] strict-boundaries found ${diagnostics.length} TypeScript error(s) across ${boundaryFiles.size} files.`);
    return 1;
  }

  console.log(`[PASS] strict-boundaries (noUncheckedIndexedAccess): 0 errors across ${boundaryFiles.size} boundary files.`);
  return 0;
}

function formatHost(rootDir: string): ts.FormatDiagnosticsHost {
  return {
    getCurrentDirectory: () => rootDir,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => '\n',
  };
}

process.exit(main());
