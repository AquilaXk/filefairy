#!/usr/bin/env tsx
/**
 * Public API surface snapshot and SemVer guard for all six publishable npm packages.
 *
 * Uses the repository TypeScript Compiler API (`typescript`) to extract deterministic
 * export snapshots across `sdk/typescript`, `sdk/cli`, `packages/filefairy-archive`,
 * `packages/filefairy-format-signatures`, `packages/filefairy-subtitles`, and
 * `packages/filefairy-mcp`.
 *
 * Usage:
 *   npx tsx scripts/guard-api-surface.ts
 *   npx tsx scripts/guard-api-surface.ts --update
 *   npx tsx scripts/guard-api-surface.ts --check-base <base-snapshot.json> [--strict-release]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SNAPSHOT_RELATIVE_PATH = path.join('.github', 'ci', 'package-api-snapshots.json');
const SCHEMA_VERSION = 1 as const;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export type ExportKind =
  | 'value+type'
  | 'class'
  | 'function'
  | 'const'
  | 'type'
  | 'interface'
  | 'enum'
  | 'namespace';

export interface MemberSnapshot {
  kind: 'method' | 'property' | 'accessor' | 'constructor' | 'call' | 'index';
  static?: boolean;
  optional?: boolean;
  deprecated: boolean;
  signature: string;
}

export interface SymbolSnapshot {
  kind: ExportKind;
  deprecated: boolean;
  signature: string;
  members?: Record<string, MemberSnapshot>;
}

export interface OpenApiSummary {
  paths: string[];
  schemas: string[];
}

export interface PackageApiSnapshot {
  name: string;
  version: string;
  exportsField: Record<string, unknown> | string | null;
  binField: Record<string, string> | string | null;
  symbols: Record<string, SymbolSnapshot>;
  openApiSummary?: OpenApiSummary;
  mcpTools?: string[];
}

export interface ApiSnapshotDocument {
  schemaVersion: 1;
  packages: Record<string, PackageApiSnapshot>;
}

export interface PackageTarget {
  dir: string;
  entry: string;
  tsconfig?: string;
  dtsEntry?: string;
  allowJs?: boolean;
  openApiExports?: readonly string[];
  extractMcpTools?: boolean;
}

export const PACKAGE_TARGETS: readonly PackageTarget[] = [
  {
    dir: 'packages/filefairy-archive',
    entry: 'src/index.ts',
    tsconfig: 'tsconfig.json',
    dtsEntry: 'dist/index.d.ts',
  },
  {
    dir: 'packages/filefairy-format-signatures',
    entry: 'src/index.ts',
    tsconfig: 'tsconfig.json',
    dtsEntry: 'dist/index.d.ts',
  },
  {
    dir: 'packages/filefairy-mcp',
    entry: 'src/index.ts',
    tsconfig: 'tsconfig.json',
    dtsEntry: 'dist/index.d.ts',
    extractMcpTools: true,
  },
  {
    dir: 'packages/filefairy-subtitles',
    entry: 'src/index.ts',
    tsconfig: 'tsconfig.json',
    dtsEntry: 'dist/index.d.ts',
  },
  {
    dir: 'sdk/cli',
    entry: 'src/cli.mjs',
    allowJs: true,
  },
  {
    dir: 'sdk/typescript',
    entry: 'src/index.ts',
    tsconfig: 'tsconfig.json',
    dtsEntry: 'dist/index.d.ts',
    openApiExports: ['components', 'operations', 'paths'],
  },
];

export interface ApiChange {
  packageDir: string;
  packageName: string;
  category: 'breaking' | 'additive' | 'compatible';
  code: string;
  detail: string;
}

export interface PackageDiffResult {
  packageDir: string;
  packageName: string;
  baseVersion: string;
  headVersion: string;
  breaking: ApiChange[];
  additive: ApiChange[];
  compatible: ApiChange[];
}

export interface SemverClassificationResult {
  ok: boolean;
  packageDiffs: PackageDiffResult[];
  violations: string[];
}

export interface ExtractResult {
  document: ApiSnapshotDocument;
  dtsDriftErrors: string[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | undefined;
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  };
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortJsonValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function normalizeSignature(raw: string): string {
  return raw
    .replace(/import\("[^"]+"\)\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isStdlibDeclaration(decl: ts.Declaration): boolean {
  const fileName = decl.getSourceFile().fileName.replace(/\\/g, '/');
  return fileName.includes('/typescript/lib/lib.') || fileName.includes('/@types/node/');
}

function hasDeprecatedTag(symbol: ts.Symbol, checker: ts.TypeChecker): boolean {
  if (symbol.getJsDocTags(checker).some((tag) => tag.name === 'deprecated')) {
    return true;
  }
  for (const decl of symbol.getDeclarations() ?? []) {
    if (ts.getJSDocTags(decl).some((tag) => tag.tagName.text === 'deprecated')) {
      return true;
    }
    const parent = decl.parent;
    if (parent && ts.isVariableDeclarationList(parent) && parent.parent && ts.isVariableStatement(parent.parent)) {
      if (ts.getJSDocTags(parent.parent).some((tag) => tag.tagName.text === 'deprecated')) {
        return true;
      }
    }
  }
  return false;
}

function resolveTargetSymbol(exportSymbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  if ((exportSymbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      return checker.getAliasedSymbol(exportSymbol);
    } catch {
      return exportSymbol;
    }
  }
  return exportSymbol;
}

function hasNonPublicModifier(decl: ts.Declaration): boolean {
  const flags = ts.getCombinedModifierFlags(decl);
  return (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0;
}

function isPrivateName(name: string): boolean {
  return name.startsWith('#') || name.startsWith('__@');
}

function formatType(checker: ts.TypeChecker, type: ts.Type, enclosing?: ts.Node): string {
  const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.OmitParameterModifiers;
  return normalizeSignature(checker.typeToString(type, enclosing, flags));
}

function formatSignatureObject(checker: ts.TypeChecker, sig: ts.Signature, enclosing?: ts.Node): string {
  const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.OmitParameterModifiers;
  return normalizeSignature(checker.signatureToString(sig, enclosing, flags));
}

function formatJsFunctionDecl(decl: ts.FunctionDeclaration): string {
  const params = decl.parameters.map((param) => {
    const rest = param.dotDotDotToken ? '...' : '';
    const name = param.name.getText();
    const optional = param.initializer || param.questionToken ? '?' : '';
    return `${rest}${name}${optional}`;
  });
  const prefix = decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
  return normalizeSignature(`${prefix}(${params.join(', ')}) => unknown`);
}

function classifyExportKind(
  targetSymbol: ts.Symbol,
  valueType: ts.Type | undefined,
  checker: ts.TypeChecker
): ExportKind {
  const flags = targetSymbol.flags;
  const hasValue = (flags & ts.SymbolFlags.Value) !== 0;
  const hasType = (flags & ts.SymbolFlags.Type) !== 0;

  if ((flags & ts.SymbolFlags.Class) !== 0) return 'class';
  if (hasValue && hasType) return 'value+type';
  if ((flags & ts.SymbolFlags.Enum) !== 0) return 'enum';
  if ((flags & ts.SymbolFlags.Function) !== 0) return 'function';
  if (hasValue) {
    if (valueType) {
      const callSigs = checker.getSignaturesOfType(valueType, ts.SignatureKind.Call);
      const constructSigs = checker.getSignaturesOfType(valueType, ts.SignatureKind.Construct);
      const props = checker.getPropertiesOfType(valueType);
      if (callSigs.length > 0 && constructSigs.length === 0 && props.length === 0) {
        return 'function';
      }
    }
    return 'const';
  }
  if ((flags & ts.SymbolFlags.Interface) !== 0) return 'interface';
  if ((flags & ts.SymbolFlags.TypeAlias) !== 0) return 'type';
  if ((flags & ts.SymbolFlags.Namespace) !== 0) return 'namespace';
  return 'type';
}

function memberKindForDeclaration(decl: ts.Declaration | undefined, memberType: ts.Type, checker: ts.TypeChecker): MemberSnapshot['kind'] {
  if (decl) {
    if (ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl)) return 'method';
    if (ts.isGetAccessorDeclaration(decl) || ts.isSetAccessorDeclaration(decl)) return 'accessor';
    if (ts.isConstructorDeclaration(decl) || ts.isConstructSignatureDeclaration(decl)) return 'constructor';
  }
  const callSigs = checker.getSignaturesOfType(memberType, ts.SignatureKind.Call);
  if (callSigs.length > 0) return 'method';
  return 'property';
}

function extractMembersFromType(
  type: ts.Type,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  isStatic: boolean,
  members: Record<string, MemberSnapshot>
): void {
  const props = checker.getPropertiesOfType(type).sort((a, b) => a.getName().localeCompare(b.getName()));
  for (const prop of props) {
    const name = prop.getName();
    if (isPrivateName(name) || (isStatic && name === 'prototype')) continue;
    const decls = prop.getDeclarations() ?? [];
    if (decls.length > 0 && decls.every((d) => isStdlibDeclaration(d))) continue;
    if (decls.some((d) => hasNonPublicModifier(d))) continue;

    const primaryDecl = decls[0];
    const propType = checker.getTypeOfSymbolAtLocation(prop, primaryDecl ?? anchor);
    const kind = memberKindForDeclaration(primaryDecl, propType, checker);
    const key = isStatic ? `static.${name}` : name;
    const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0;

    let signature: string;
    if (kind === 'method') {
      const callSigs = checker.getSignaturesOfType(propType, ts.SignatureKind.Call);
      signature =
        callSigs.length > 0
          ? callSigs.map((s) => formatSignatureObject(checker, s, primaryDecl ?? anchor)).join(' | ')
          : formatType(checker, propType, primaryDecl ?? anchor);
    } else {
      signature = formatType(checker, propType, primaryDecl ?? anchor);
    }

    const entry: MemberSnapshot = {
      kind,
      deprecated: hasDeprecatedTag(prop, checker),
      signature,
    };
    if (isStatic) entry.static = true;
    if (optional) entry.optional = true;
    members[key] = entry;
  }
}

function extractClassOrInterfaceMembers(
  targetSymbol: ts.Symbol,
  kind: ExportKind,
  checker: ts.TypeChecker,
  anchor: ts.Node
): Record<string, MemberSnapshot> | undefined {
  if (kind !== 'class' && kind !== 'interface' && kind !== 'value+type') {
    return undefined;
  }
  const members: Record<string, MemberSnapshot> = {};

  const declaredType = checker.getDeclaredTypeOfSymbol(targetSymbol);
  extractMembersFromType(declaredType, checker, anchor, false, members);

  const callSigs = checker.getSignaturesOfType(declaredType, ts.SignatureKind.Call);
  if (callSigs.length > 0) {
    members['<call>'] = {
      kind: 'call',
      deprecated: false,
      signature: callSigs.map((s) => formatSignatureObject(checker, s, anchor)).join(' | '),
    };
  }

  const constructSigsDeclared = checker.getSignaturesOfType(declaredType, ts.SignatureKind.Construct);
  if (constructSigsDeclared.length > 0) {
    members['<new>'] = {
      kind: 'constructor',
      deprecated: false,
      signature: constructSigsDeclared.map((s) => `new ${formatSignatureObject(checker, s, anchor)}`).join(' | '),
    };
  }

  if (kind === 'class' || kind === 'value+type') {
    const valueType = checker.getTypeOfSymbolAtLocation(targetSymbol, anchor);
    const constructSigs = checker.getSignaturesOfType(valueType, ts.SignatureKind.Construct);
    if (constructSigs.length > 0 && !members['<new>']) {
      members['<new>'] = {
        kind: 'constructor',
        static: true,
        deprecated: false,
        signature: constructSigs.map((s) => `new ${formatSignatureObject(checker, s, anchor)}`).join(' | '),
      };
    }
    extractMembersFromType(valueType, checker, anchor, true, members);
  }

  const keys = Object.keys(members).sort();
  if (keys.length === 0) return undefined;
  const sorted: Record<string, MemberSnapshot> = {};
  for (const key of keys) sorted[key] = members[key];
  return sorted;
}

function extractOpenApiSummary(
  exportsMap: Map<string, ts.Symbol>,
  checker: ts.TypeChecker,
  anchor: ts.Node
): OpenApiSummary {
  const pathsSym = exportsMap.get('paths');
  const componentsSym = exportsMap.get('components');
  const pathKeys: string[] = [];
  const schemaKeys: string[] = [];

  if (pathsSym) {
    const target = resolveTargetSymbol(pathsSym, checker);
    const pathsType = checker.getDeclaredTypeOfSymbol(target);
    for (const prop of checker.getPropertiesOfType(pathsType)) {
      pathKeys.push(prop.getName());
    }
  }
  if (componentsSym) {
    const target = resolveTargetSymbol(componentsSym, checker);
    const compType = checker.getDeclaredTypeOfSymbol(target);
    const schemasProp = checker.getPropertyOfType(compType, 'schemas');
    if (schemasProp) {
      const schemasType = checker.getTypeOfSymbolAtLocation(schemasProp, schemasProp.valueDeclaration ?? anchor);
      for (const prop of checker.getPropertiesOfType(schemasType)) {
        schemaKeys.push(prop.getName());
      }
    }
  }

  return {
    paths: pathKeys.sort(),
    schemas: schemaKeys.sort(),
  };
}

function extractMcpToolNames(sourceFile: ts.SourceFile): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'TOOL_DEFINITIONS' &&
      node.initializer &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(element)) continue;
        for (const prop of element.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ((ts.isIdentifier(prop.name) && prop.name.text === 'name') ||
              (ts.isStringLiteral(prop.name) && prop.name.text === 'name')) &&
            ts.isStringLiteral(prop.initializer)
          ) {
            names.push(prop.initializer.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...new Set(names)].sort();
}

function createCachedHost(
  options: ts.CompilerOptions,
  sharedSourceFiles: Map<string, ts.SourceFile>
): ts.CompilerHost {
  const base = ts.createCompilerHost(options);
  const origGetSourceFile = base.getSourceFile.bind(base);
  base.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
    const normalized = fileName.replace(/\\/g, '/');
    const isSharedLib =
      !shouldCreateNewSourceFile &&
      (normalized.includes('/node_modules/typescript/lib/') || normalized.includes('/node_modules/@types/'));
    if (isSharedLib) {
      const cached = sharedSourceFiles.get(normalized);
      if (cached) return cached;
      const loaded = origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
      if (loaded) sharedSourceFiles.set(normalized, loaded);
      return loaded;
    }
    return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
  };
  return base;
}

function createProgramForTarget(
  target: PackageTarget,
  root: string,
  sharedSourceFiles: Map<string, ts.SourceFile>
): { program: ts.Program; entryAbs: string } {
  const pkgRoot = path.join(root, target.dir);
  const entryAbs = path.join(pkgRoot, target.entry);
  if (!fs.existsSync(entryAbs)) {
    throw new Error(`Entry file not found for ${target.dir}: ${entryAbs}`);
  }

  if (target.allowJs) {
    const options: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noEmit: true,
      noLib: true,
      types: [],
      skipLibCheck: true,
    };
    const program = ts.createProgram([entryAbs], options, createCachedHost(options, sharedSourceFiles));
    return { program, entryAbs };
  }

  const tsconfigPath = path.join(pkgRoot, target.tsconfig ?? 'tsconfig.json');
  const readResult = ts.readConfigFile(tsconfigPath, (file) => fs.readFileSync(file, 'utf8'));
  if (readResult.error) {
    throw new Error(`Failed reading ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, pkgRoot);
  const fileNames = parsed.fileNames.includes(entryAbs) ? parsed.fileNames : [...parsed.fileNames, entryAbs];
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
  };
  const program = ts.createProgram(fileNames, options, createCachedHost(options, sharedSourceFiles));
  return { program, entryAbs };
}

function extractDtsTopLevelExports(dtsAbs: string): string[] {
  const program = ts.createProgram([dtsAbs], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(dtsAbs);
  if (!sourceFile) {
    throw new Error(`Could not load declaration file ${dtsAbs}`);
  }
  const moduleSym = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSym) return [];
  return checker
    .getExportsOfModule(moduleSym)
    .map((sym) => sym.getName())
    .sort();
}

function buildSymbolSignature(
  exportName: string,
  targetSymbol: ts.Symbol,
  kind: ExportKind,
  valueType: ts.Type | undefined,
  checker: ts.TypeChecker,
  anchor: ts.Node,
  allowJs: boolean
): string {
  const decl = targetSymbol.valueDeclaration ?? targetSymbol.declarations?.[0] ?? anchor;

  if (allowJs) {
    if (ts.isFunctionDeclaration(decl)) {
      return formatJsFunctionDecl(decl);
    }
    if (ts.isVariableDeclaration(decl) && decl.initializer && ts.isStringLiteral(decl.initializer)) {
      return 'string';
    }
    return valueType ? formatType(checker, valueType, decl) : 'unknown';
  }

  if (kind === 'class') {
    return `class ${targetSymbol.getName()}`;
  }
  if (kind === 'interface') {
    return `interface ${targetSymbol.getName()}`;
  }
  if (kind === 'value+type') {
    return `value+type ${exportName}`;
  }
  if (kind === 'function' && valueType) {
    const callSigs = checker.getSignaturesOfType(valueType, ts.SignatureKind.Call);
    if (callSigs.length > 0) {
      return callSigs.map((s) => formatSignatureObject(checker, s, decl)).join(' | ');
    }
    return formatType(checker, valueType, decl);
  }
  if (kind === 'const' || kind === 'enum') {
    return valueType ? formatType(checker, valueType, decl) : kind;
  }
  const declaredType = checker.getDeclaredTypeOfSymbol(targetSymbol);
  return formatType(checker, declaredType, decl);
}

function extractSinglePackageSnapshot(
  target: PackageTarget,
  root: string,
  sharedSourceFiles: Map<string, ts.SourceFile>
): { snapshot: PackageApiSnapshot; dtsDriftError: string | null } {
  const pkgJsonPath = path.join(root, target.dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
    name: string;
    version: string;
    exports?: Record<string, unknown> | string;
    bin?: Record<string, string> | string;
  };

  const { program, entryAbs } = createProgramForTarget(target, root, sharedSourceFiles);
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(entryAbs);
  if (!sourceFile) {
    throw new Error(`Could not resolve entry source file ${entryAbs}`);
  }
  const moduleSym = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSym) {
    throw new Error(`Entry source file ${entryAbs} is not a module`);
  }

  const exportsList = checker
    .getExportsOfModule(moduleSym)
    .sort((a, b) => a.getName().localeCompare(b.getName()));
  const exportsMap = new Map(exportsList.map((sym) => [sym.getName(), sym]));
  const openApiSet = new Set(target.openApiExports ?? []);

  const symbols: Record<string, SymbolSnapshot> = {};
  for (const exportSym of exportsList) {
    const exportName = exportSym.getName();
    const targetSym = resolveTargetSymbol(exportSym, checker);
    const deprecated = hasDeprecatedTag(exportSym, checker) || hasDeprecatedTag(targetSym, checker);

    if (openApiSet.has(exportName)) {
      symbols[exportName] = {
        kind: 'interface',
        deprecated,
        signature: '<openapi-generated>',
      };
      continue;
    }

    const anchor = targetSym.valueDeclaration ?? targetSym.declarations?.[0] ?? sourceFile;
    const hasValue = (targetSym.flags & ts.SymbolFlags.Value) !== 0;
    const valueType = hasValue ? checker.getTypeOfSymbolAtLocation(targetSym, anchor) : undefined;
    const kind = classifyExportKind(targetSym, valueType, checker);
    const signature = buildSymbolSignature(
      exportName,
      targetSym,
      kind,
      valueType,
      checker,
      anchor,
      target.allowJs === true
    );
    const members = target.allowJs ? undefined : extractClassOrInterfaceMembers(targetSym, kind, checker, anchor);

    const entry: SymbolSnapshot = { kind, deprecated, signature };
    if (members) entry.members = members;
    symbols[exportName] = entry;
  }

  const snapshot: PackageApiSnapshot = {
    name: pkg.name,
    version: pkg.version,
    exportsField: pkg.exports !== undefined ? (sortJsonValue(pkg.exports) as Record<string, unknown> | string) : null,
    binField: pkg.bin !== undefined ? (sortJsonValue(pkg.bin) as Record<string, string> | string) : null,
    symbols,
  };

  if (target.openApiExports && target.openApiExports.length > 0) {
    snapshot.openApiSummary = extractOpenApiSummary(exportsMap, checker, sourceFile);
  }

  if (target.extractMcpTools) {
    const mcpTools = extractMcpToolNames(sourceFile);
    if (mcpTools.length === 0) {
      throw new Error(`Failed to extract TOOL_DEFINITIONS names from ${target.dir}/${target.entry}`);
    }
    snapshot.mcpTools = mcpTools;
  }

  let dtsDriftError: string | null = null;
  if (target.dtsEntry) {
    const dtsAbs = path.join(root, target.dir, target.dtsEntry);
    if (fs.existsSync(dtsAbs)) {
      const sourceNames = Object.keys(symbols).sort();
      const dtsNames = extractDtsTopLevelExports(dtsAbs);
      const missingInDts = sourceNames.filter((name) => !dtsNames.includes(name));
      const extraInDts = dtsNames.filter((name) => !sourceNames.includes(name));
      if (missingInDts.length > 0 || extraInDts.length > 0) {
        dtsDriftError =
          `${target.dir}/${target.dtsEntry} export drift vs ${target.entry}: ` +
          `missingInDts=[${missingInDts.join(', ')}] extraInDts=[${extraInDts.join(', ')}]`;
      }
    }
  }

  return { snapshot, dtsDriftError };
}

/** Extracts deterministic public API snapshots for all configured npm packages. */
export function extractAllPackageSnapshots(
  root: string = ROOT,
  targets: readonly PackageTarget[] = PACKAGE_TARGETS
): ExtractResult {
  const packages: Record<string, PackageApiSnapshot> = {};
  const dtsDriftErrors: string[] = [];
  const sortedTargets = [...targets].sort((a, b) => a.dir.localeCompare(b.dir));
  const sharedSourceFiles = new Map<string, ts.SourceFile>();

  for (const target of sortedTargets) {
    const { snapshot, dtsDriftError } = extractSinglePackageSnapshot(target, root, sharedSourceFiles);
    packages[target.dir] = snapshot;
    if (dtsDriftError) dtsDriftErrors.push(dtsDriftError);
  }

  return {
    document: { schemaVersion: SCHEMA_VERSION, packages },
    dtsDriftErrors,
  };
}

function isValueKind(kind: ExportKind): boolean {
  return kind === 'value+type' || kind === 'class' || kind === 'function' || kind === 'const' || kind === 'enum';
}

function splitTopLevelParams(paramList: string): string[] {
  const trimmed = paramList.trim();
  if (trimmed === '') return [];
  const params: string[] = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let start = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '<') depthAngle += 1;
    else if (ch === '>' && trimmed[i - 1] !== '=') depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === ',' && depthAngle === 0 && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      params.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  params.push(trimmed.slice(start).trim());
  return params;
}

function splitFunctionSignature(sig: string): { prefix: string; params: string[]; returnType: string } | null {
  const trimmed = sig.trim();
  let prefix = '';
  let idx = 0;

  if (trimmed.startsWith('async ')) {
    prefix += 'async ';
    idx = 6;
  }
  if (trimmed.startsWith('new ', idx)) {
    prefix += 'new ';
    idx += 4;
  }
  if (trimmed[idx] === '<') {
    let depth = 0;
    const start = idx;
    while (idx < trimmed.length) {
      if (trimmed[idx] === '<') depth += 1;
      else if (trimmed[idx] === '>') {
        depth -= 1;
        if (depth === 0) {
          idx += 1;
          break;
        }
      }
      idx += 1;
    }
    prefix += trimmed.slice(start, idx);
  }
  if (trimmed[idx] !== '(') return null;

  let depth = 0;
  const paramStart = idx + 1;
  let closeParen = -1;
  for (let i = idx; i < trimmed.length; i += 1) {
    if (trimmed[i] === '(') depth += 1;
    else if (trimmed[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        closeParen = i;
        break;
      }
    }
  }
  if (closeParen === -1) return null;

  const rest = trimmed.slice(closeParen + 1).trim();
  let returnType: string;
  if (rest.startsWith('=>')) {
    returnType = rest.slice(2).trim();
  } else if (rest.startsWith(':')) {
    returnType = rest.slice(1).trim();
  } else {
    return null;
  }

  return {
    prefix,
    params: splitTopLevelParams(trimmed.slice(paramStart, closeParen)),
    returnType,
  };
}

function isOptionalParam(param: string): boolean {
  const trimmed = param.trim();
  if (trimmed.startsWith('...')) return true;
  const colonIdx = trimmed.indexOf(':');
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)) return true;
  const namePart = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx).trim();
  if (namePart.endsWith('?')) return true;
  return false;
}

interface ObjectTypeMember {
  optional: boolean;
  type: string;
}

function splitTopLevelDelimiter(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inQuote: string | null = null;
  let start = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '<') {
      depthAngle += 1;
    } else if (ch === '>' && text[i - 1] !== '=') {
      depthAngle = Math.max(0, depthAngle - 1);
    } else if (ch === '(') {
      depthParen += 1;
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === '{') {
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (
      ch === delimiter &&
      depthAngle === 0 &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      const piece = text.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripOuterParens(raw: string): string {
  let trimmed = raw.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < trimmed.length - 1; i += 1) {
      if (trimmed[i] === '(') depth += 1;
      else if (trimmed[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseObjectTypeLiteral(raw: string): Map<string, ObjectTypeMember> | null {
  const trimmed = stripOuterParens(raw);
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let depth = 0;
  for (let i = 0; i < trimmed.length - 1; i += 1) {
    if (trimmed[i] === '{') depth += 1;
    else if (trimmed[i] === '}') {
      depth -= 1;
      if (depth === 0) return null;
    }
  }
  const inner = trimmed.slice(1, -1).trim();
  const members = new Map<string, ObjectTypeMember>();
  if (!inner) return members;

  for (const entry of splitTopLevelDelimiter(inner, ';')) {
    const colonIdx = findTopLevelColon(entry);
    if (colonIdx === -1) return null;
    let rawKey = entry.slice(0, colonIdx).trim();
    const type = entry.slice(colonIdx + 1).trim();
    if (!rawKey || !type) return null;
    if (rawKey.startsWith('readonly ')) rawKey = rawKey.slice('readonly '.length).trim();
    const optional = rawKey.endsWith('?');
    const key = optional ? rawKey.slice(0, -1).trim() : rawKey;
    members.set(key, { optional, type });
  }
  return members;
}

function findTopLevelColon(entry: string): number {
  let depthBracket = 0;
  let depthParen = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < entry.length; i += 1) {
    const ch = entry[i];
    if (inQuote !== null) {
      if (ch === '\\') i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") inQuote = ch;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === ':' && depthBracket === 0 && depthParen === 0) return i;
  }
  return -1;
}

function isStringLiteralToken(token: string): boolean {
  const trimmed = token.trim();
  return (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  );
}

function isCompatibleUnionChange(baseParts: readonly string[], headParts: readonly string[]): boolean {
  const baseHasUndef = baseParts.includes('undefined');
  const headHasUndef = headParts.includes('undefined');
  if (baseHasUndef && !headHasUndef) return false;
  const baseNonUndef = baseParts.filter((part) => part !== 'undefined');
  const headNonUndef = headParts.filter((part) => part !== 'undefined');

  if (baseNonUndef.length === 1 && headNonUndef.length === 1 && baseHasUndef === headHasUndef) {
    return isCompatibleTypeChange(baseNonUndef[0], headNonUndef[0], false);
  }
  if (
    baseNonUndef.length > 0 &&
    baseNonUndef.every(isStringLiteralToken) &&
    headNonUndef.every(isStringLiteralToken)
  ) {
    const headSet = new Set(headNonUndef);
    return baseNonUndef.every((member) => headSet.has(member));
  }
  return false;
}

function isCompatibleObjectChange(
  baseObj: Map<string, ObjectTypeMember>,
  headObj: Map<string, ObjectTypeMember>,
  allowNewRequiredMembers: boolean
): boolean {
  for (const [key, baseMember] of baseObj) {
    const headMember = headObj.get(key);
    if (!headMember) return false;
    if (baseMember.optional && !headMember.optional) return false;
    if (!isCompatibleTypeChange(baseMember.type, headMember.type, false)) return false;
  }
  for (const [key, headMember] of headObj) {
    if (!baseObj.has(key) && !headMember.optional && !allowNewRequiredMembers) {
      return false;
    }
  }
  return true;
}

function isCompatibleTypeChange(baseSig: string, headSig: string, allowNewRequiredMembers: boolean): boolean {
  const base = stripOuterParens(baseSig);
  const head = stripOuterParens(headSig);
  if (base === head) return true;

  if (base.endsWith('[]') && head.endsWith('[]')) {
    return isCompatibleTypeChange(base.slice(0, -2), head.slice(0, -2), false);
  }

  const baseUnion = splitTopLevelDelimiter(base, '|');
  const headUnion = splitTopLevelDelimiter(head, '|');
  if (baseUnion.length > 1 || headUnion.length > 1) {
    return isCompatibleUnionChange(baseUnion, headUnion);
  }

  const baseObj = parseObjectTypeLiteral(base);
  const headObj = parseObjectTypeLiteral(head);
  if (baseObj && headObj) {
    return isCompatibleObjectChange(baseObj, headObj, allowNewRequiredMembers);
  }

  return false;
}

/**
 * Returns true when `headSig` is strictly a backward-compatible evolution of `baseSig`
 * (identical signature, trailing optional/rest parameters on functions, or additive optional
 * properties / widened string-literal unions on object types).
 */
export function isCompatibleSignatureChange(
  baseSig: string,
  headSig: string,
  options: { allowNewRequiredMembers?: boolean } = {}
): boolean {
  if (baseSig === headSig) return true;
  const baseFn = splitFunctionSignature(baseSig);
  const headFn = splitFunctionSignature(headSig);
  if (baseFn && headFn) {
    if (baseFn.prefix !== headFn.prefix || baseFn.returnType !== headFn.returnType) return false;
    if (headFn.params.length <= baseFn.params.length) return false;

    for (let i = 0; i < baseFn.params.length; i += 1) {
      if (baseFn.params[i] !== headFn.params[i]) return false;
    }
    for (let i = baseFn.params.length; i < headFn.params.length; i += 1) {
      if (!isOptionalParam(headFn.params[i])) return false;
    }
    return true;
  }
  return isCompatibleTypeChange(baseSig, headSig, options.allowNewRequiredMembers === true);
}

function extractFieldKeys(field: Record<string, unknown> | string | null): string[] {
  if (field === null) return [];
  if (typeof field === 'string') return ['.'];
  return Object.keys(field).sort();
}

function diffExportsAndBin(
  pkgDir: string,
  basePkg: PackageApiSnapshot,
  headPkg: PackageApiSnapshot,
  breaking: ApiChange[],
  additive: ApiChange[]
): void {
  const baseExportKeys = new Set(extractFieldKeys(basePkg.exportsField));
  const headExportKeys = new Set(extractFieldKeys(headPkg.exportsField));
  for (const key of baseExportKeys) {
    if (!headExportKeys.has(key)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-export-subpath',
        detail: `exports subpath "${key}" was removed`,
      });
    }
  }
  for (const key of headExportKeys) {
    if (!baseExportKeys.has(key)) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-export-subpath',
        detail: `exports subpath "${key}" was added`,
      });
    }
  }

  const baseBins = new Set(extractFieldKeys(basePkg.binField));
  const headBins = new Set(extractFieldKeys(headPkg.binField));
  for (const binName of baseBins) {
    if (!headBins.has(binName)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-bin-command',
        detail: `bin command "${binName}" was removed`,
      });
    }
  }
  for (const binName of headBins) {
    if (!baseBins.has(binName)) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-bin-command',
        detail: `bin command "${binName}" was added`,
      });
    }
  }
}

function diffMcpAndOpenApi(
  pkgDir: string,
  basePkg: PackageApiSnapshot,
  headPkg: PackageApiSnapshot,
  breaking: ApiChange[],
  additive: ApiChange[]
): void {
  const baseTools = new Set(basePkg.mcpTools ?? []);
  const headTools = new Set(headPkg.mcpTools ?? []);
  for (const tool of baseTools) {
    if (!headTools.has(tool)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-mcp-tool',
        detail: `MCP tool "${tool}" was removed`,
      });
    }
  }
  for (const tool of headTools) {
    if (!baseTools.has(tool)) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-mcp-tool',
        detail: `MCP tool "${tool}" was added`,
      });
    }
  }

  const basePaths = new Set(basePkg.openApiSummary?.paths ?? []);
  const headPaths = new Set(headPkg.openApiSummary?.paths ?? []);
  for (const route of basePaths) {
    if (!headPaths.has(route)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-openapi-path',
        detail: `OpenAPI path "${route}" was removed`,
      });
    }
  }
  for (const route of headPaths) {
    if (!basePaths.has(route)) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-openapi-path',
        detail: `OpenAPI path "${route}" was added`,
      });
    }
  }

  const baseSchemas = new Set(basePkg.openApiSummary?.schemas ?? []);
  const headSchemas = new Set(headPkg.openApiSummary?.schemas ?? []);
  for (const schema of baseSchemas) {
    if (!headSchemas.has(schema)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-openapi-schema',
        detail: `OpenAPI schema "${schema}" was removed`,
      });
    }
  }
  for (const schema of headSchemas) {
    if (!baseSchemas.has(schema)) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-openapi-schema',
        detail: `OpenAPI schema "${schema}" was added`,
      });
    }
  }
}

function diffMembers(
  pkgDir: string,
  pkgName: string,
  symbolName: string,
  baseMembers: Record<string, MemberSnapshot>,
  headMembers: Record<string, MemberSnapshot>,
  breaking: ApiChange[],
  additive: ApiChange[],
  compatible: ApiChange[]
): void {
  for (const [memberName, baseMember] of Object.entries(baseMembers)) {
    const headMember = headMembers[memberName];
    if (!headMember) {
      breaking.push({
        packageDir: pkgDir,
        packageName: pkgName,
        category: 'breaking',
        code: 'removed-member',
        detail: `${symbolName}.${memberName} was removed`,
      });
      continue;
    }
    if (Boolean(baseMember.static) !== Boolean(headMember.static)) {
      breaking.push({
        packageDir: pkgDir,
        packageName: pkgName,
        category: 'breaking',
        code: 'changed-member-static',
        detail: `${symbolName}.${memberName} static modifier changed`,
      });
    }
    if (baseMember.optional === true && !headMember.optional) {
      breaking.push({
        packageDir: pkgDir,
        packageName: pkgName,
        category: 'breaking',
        code: 'member-made-required',
        detail: `${symbolName}.${memberName} changed from optional to required`,
      });
    }
    if (baseMember.signature !== headMember.signature) {
      if (isCompatibleSignatureChange(baseMember.signature, headMember.signature)) {
        additive.push({
          packageDir: pkgDir,
          packageName: pkgName,
          category: 'additive',
          code: 'extended-member-signature',
          detail: `${symbolName}.${memberName} added optional parameter(s)`,
        });
      } else {
        breaking.push({
          packageDir: pkgDir,
          packageName: pkgName,
          category: 'breaking',
          code: 'incompatible-member-signature',
          detail: `${symbolName}.${memberName} signature changed: "${baseMember.signature}" -> "${headMember.signature}"`,
        });
      }
    }
    if (baseMember.deprecated !== headMember.deprecated) {
      compatible.push({
        packageDir: pkgDir,
        packageName: pkgName,
        category: 'compatible',
        code: headMember.deprecated ? 'deprecated-member' : 'undeprecated-member',
        detail: `${symbolName}.${memberName} @deprecated ${baseMember.deprecated} -> ${headMember.deprecated}`,
      });
    }
  }

  for (const memberName of Object.keys(headMembers)) {
    if (!(memberName in baseMembers)) {
      additive.push({
        packageDir: pkgDir,
        packageName: pkgName,
        category: 'additive',
        code: 'added-member',
        detail: `${symbolName}.${memberName} was added`,
      });
    }
  }
}

function isCompatibleKindChange(baseKind: ExportKind, headKind: ExportKind): boolean {
  if (baseKind === headKind) return true;
  if (!isValueKind(baseKind) && headKind === 'value+type') return true;
  return false;
}

/** Compares two API snapshot documents and returns categorized breaking, additive, and compatible changes per package. */
export function diffPackageSnapshots(baseDoc: ApiSnapshotDocument, headDoc: ApiSnapshotDocument): PackageDiffResult[] {
  const allDirs = [...new Set([...Object.keys(baseDoc.packages), ...Object.keys(headDoc.packages)])].sort();
  const diffs: PackageDiffResult[] = [];

  for (const pkgDir of allDirs) {
    const basePkg = baseDoc.packages[pkgDir];
    const headPkg = headDoc.packages[pkgDir];
    const breaking: ApiChange[] = [];
    const additive: ApiChange[] = [];
    const compatible: ApiChange[] = [];

    if (basePkg && !headPkg) {
      breaking.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        category: 'breaking',
        code: 'removed-package',
        detail: `package "${basePkg.name}" (${pkgDir}) was removed from API snapshots`,
      });
      diffs.push({
        packageDir: pkgDir,
        packageName: basePkg.name,
        baseVersion: basePkg.version,
        headVersion: '0.0.0',
        breaking,
        additive,
        compatible,
      });
      continue;
    }

    if (!basePkg && headPkg) {
      additive.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        category: 'additive',
        code: 'added-package',
        detail: `package "${headPkg.name}" (${pkgDir}) was added`,
      });
      diffs.push({
        packageDir: pkgDir,
        packageName: headPkg.name,
        baseVersion: '0.0.0',
        headVersion: headPkg.version,
        breaking,
        additive,
        compatible,
      });
      continue;
    }

    if (!basePkg || !headPkg) continue;

    diffExportsAndBin(pkgDir, basePkg, headPkg, breaking, additive);
    diffMcpAndOpenApi(pkgDir, basePkg, headPkg, breaking, additive);

    for (const [symbolName, baseSym] of Object.entries(basePkg.symbols)) {
      const headSym = headPkg.symbols[symbolName];
      if (!headSym) {
        breaking.push({
          packageDir: pkgDir,
          packageName: basePkg.name,
          category: 'breaking',
          code: 'removed-export',
          detail: `export "${symbolName}" was removed`,
        });
        continue;
      }

      if (!isCompatibleKindChange(baseSym.kind, headSym.kind)) {
        const downgraded = isValueKind(baseSym.kind) && !isValueKind(headSym.kind);
        breaking.push({
          packageDir: pkgDir,
          packageName: basePkg.name,
          category: 'breaking',
          code: downgraded ? 'downgraded-value-to-type' : 'changed-export-kind',
          detail: `export "${symbolName}" kind changed from "${baseSym.kind}" to "${headSym.kind}"`,
        });
      }

      if (baseSym.signature !== headSym.signature) {
        const allowNewRequiredMembers = symbolName === 'Schemas' && Boolean(basePkg.openApiSummary && headPkg.openApiSummary);
        if (isCompatibleSignatureChange(baseSym.signature, headSym.signature, { allowNewRequiredMembers })) {
          additive.push({
            packageDir: pkgDir,
            packageName: headPkg.name,
            category: 'additive',
            code: 'extended-signature',
            detail: `export "${symbolName}" added optional/additive type surface`,
          });
        } else {
          breaking.push({
            packageDir: pkgDir,
            packageName: basePkg.name,
            category: 'breaking',
            code: 'incompatible-signature',
            detail: `export "${symbolName}" signature changed: "${baseSym.signature}" -> "${headSym.signature}"`,
          });
        }
      }

      if (baseSym.deprecated !== headSym.deprecated) {
        compatible.push({
          packageDir: pkgDir,
          packageName: headPkg.name,
          category: 'compatible',
          code: headSym.deprecated ? 'deprecated-export' : 'undeprecated-export',
          detail: `export "${symbolName}" @deprecated ${baseSym.deprecated} -> ${headSym.deprecated}`,
        });
      }

      if (baseSym.members || headSym.members) {
        diffMembers(
          pkgDir,
          basePkg.name,
          symbolName,
          baseSym.members ?? {},
          headSym.members ?? {},
          breaking,
          additive,
          compatible
        );
      }
    }

    for (const symbolName of Object.keys(headPkg.symbols)) {
      if (!(symbolName in basePkg.symbols)) {
        additive.push({
          packageDir: pkgDir,
          packageName: headPkg.name,
          category: 'additive',
          code: 'added-export',
          detail: `export "${symbolName}" was added`,
        });
      }
    }

    diffs.push({
      packageDir: pkgDir,
      packageName: headPkg.name,
      baseVersion: basePkg.version,
      headVersion: headPkg.version,
      breaking,
      additive,
      compatible,
    });
  }

  return diffs;
}

/** Enforces SemVer compatibility rules against diffed base and head package snapshots. */
export function classifySemverChanges(
  baseDoc: ApiSnapshotDocument,
  headDoc: ApiSnapshotDocument,
  options: { strictRelease?: boolean } = {}
): SemverClassificationResult {
  const packageDiffs = diffPackageSnapshots(baseDoc, headDoc);
  const violations: string[] = [];

  for (const diff of packageDiffs) {
    const baseVer = parseSemver(diff.baseVersion);
    const headVer = parseSemver(diff.headVersion);
    if (!baseVer || !headVer) {
      violations.push(
        `${diff.packageName} (${diff.packageDir}): invalid semver (${diff.baseVersion} -> ${diff.headVersion})`
      );
      continue;
    }

    if (diff.breaking.length > 0 && headVer.major <= baseVer.major) {
      for (const change of diff.breaking) {
        violations.push(
          `[BREAKING] ${diff.packageName} (${diff.baseVersion} -> ${diff.headVersion}): ${change.code}: ${change.detail} (requires major version bump)`
        );
      }
    }

    if (
      options.strictRelease &&
      diff.additive.length > 0 &&
      headVer.major === baseVer.major &&
      headVer.minor <= baseVer.minor
    ) {
      for (const change of diff.additive) {
        violations.push(
          `[ADDITIVE] ${diff.packageName} (${diff.baseVersion} -> ${diff.headVersion}): ${change.code}: ${change.detail} (strict-release requires minor or major version bump)`
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    packageDiffs,
    violations,
  };
}

function serializeSnapshot(doc: ApiSnapshotDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function readSnapshotFile(filePath: string): ApiSnapshotDocument {
  const stat = fs.lstatSync(filePath);
  if (stat.size > MAX_SNAPSHOT_BYTES) {
    throw new Error(`Snapshot file ${filePath} exceeds ${MAX_SNAPSHOT_BYTES} bytes`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ApiSnapshotDocument>;
  if (parsed.schemaVersion !== SCHEMA_VERSION || !parsed.packages || typeof parsed.packages !== 'object') {
    throw new Error(`Invalid API snapshot document in ${filePath}`);
  }
  return parsed as ApiSnapshotDocument;
}

function parseCliArgs(argv: readonly string[]): {
  update: boolean;
  checkBase: string | null;
  headFile: string | null;
  strictRelease: boolean;
} {
  let update = false;
  let checkBase: string | null = null;
  let headFile: string | null = null;
  let strictRelease = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') {
      update = true;
    } else if (arg === '--strict-release') {
      strictRelease = true;
    } else if (arg === '--check-base') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--check-base requires a file path');
      checkBase = next;
      i += 1;
    } else if (arg.startsWith('--check-base=')) {
      checkBase = arg.slice('--check-base='.length);
    } else if (arg === '--head') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('--head requires a file path');
      headFile = next;
      i += 1;
    } else if (arg.startsWith('--head=')) {
      headFile = arg.slice('--head='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { update, checkBase, headFile, strictRelease };
}

function runMain(argv: readonly string[]): number {
  const args = parseCliArgs(argv);
  const snapshotPath = path.join(ROOT, SNAPSHOT_RELATIVE_PATH);

  if (args.checkBase !== null) {
    if (!fs.existsSync(args.checkBase)) {
      console.error(`guard-api-surface: base snapshot not found at ${args.checkBase}`);
      return 1;
    }
    const baseDoc = readSnapshotFile(args.checkBase);
    let headDoc: ApiSnapshotDocument;
    if (args.headFile !== null) {
      headDoc = readSnapshotFile(args.headFile);
    } else {
      const extracted = extractAllPackageSnapshots(ROOT);
      if (extracted.dtsDriftErrors.length > 0) {
        for (const err of extracted.dtsDriftErrors) console.error(`guard-api-surface: ${err}`);
        return 1;
      }
      headDoc = extracted.document;
    }

    const result = classifySemverChanges(baseDoc, headDoc, { strictRelease: args.strictRelease });
    if (!result.ok) {
      for (const violation of result.violations) {
        console.error(`guard-api-surface: ${violation}`);
      }
      return 1;
    }
    const breakingCount = result.packageDiffs.reduce((sum, d) => sum + d.breaking.length, 0);
    const additiveCount = result.packageDiffs.reduce((sum, d) => sum + d.additive.length, 0);
    const compatibleCount = result.packageDiffs.reduce((sum, d) => sum + d.compatible.length, 0);
    console.log(
      `guard-api-surface: SemVer check passed (${result.packageDiffs.length} packages; breaking=${breakingCount}, additive=${additiveCount}, compatible=${compatibleCount})`
    );
    return 0;
  }

  const { document, dtsDriftErrors } = extractAllPackageSnapshots(ROOT);
  if (dtsDriftErrors.length > 0) {
    for (const err of dtsDriftErrors) console.error(`guard-api-surface: ${err}`);
    return 1;
  }

  const serialized = serializeSnapshot(document);
  if (args.update) {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, serialized, 'utf8');
    const symbolCount = Object.values(document.packages).reduce((sum, p) => sum + Object.keys(p.symbols).length, 0);
    console.log(
      `guard-api-surface: updated ${SNAPSHOT_RELATIVE_PATH} (${Object.keys(document.packages).length} packages, ${symbolCount} exports)`
    );
    return 0;
  }

  if (!fs.existsSync(snapshotPath)) {
    console.error(`guard-api-surface: missing ${SNAPSHOT_RELATIVE_PATH}. Run "npm run guard:api-surface -- --update".`);
    return 1;
  }

  const committedRaw = fs.readFileSync(snapshotPath, 'utf8');
  if (committedRaw !== serialized) {
    const committedDoc = readSnapshotFile(snapshotPath);
    const diffs = diffPackageSnapshots(committedDoc, document);
    console.error(`guard-api-surface: public API surface drifted from ${SNAPSHOT_RELATIVE_PATH}:`);
    for (const diff of diffs) {
      if (diff.baseVersion !== diff.headVersion) {
        console.error(`  ${diff.packageName}: version ${diff.baseVersion} -> ${diff.headVersion}`);
      }
      for (const change of [...diff.breaking, ...diff.additive, ...diff.compatible]) {
        console.error(`  [${change.category.toUpperCase()}] ${diff.packageName}: ${change.code}: ${change.detail}`);
      }
    }
    console.error('guard-api-surface: run "npm run guard:api-surface -- --update" if the API change is intentional.');
    return 1;
  }

  const symbolCount = Object.values(document.packages).reduce((sum, p) => sum + Object.keys(p.symbols).length, 0);
  console.log(
    `guard-api-surface: ok (${Object.keys(document.packages).length} packages, ${symbolCount} exports matched)`
  );
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = runMain(process.argv.slice(2));
  } catch (err) {
    console.error(`guard-api-surface: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
