import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import esbuild from 'esbuild';
import { Validator } from '@seriousme/openapi-schema-validator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as getFullOpenApiJson } from '../src/app/api/openapi.json/route';
import { GET as getPublicOpenApiJson } from '../src/app/api/v1/openapi.json/route';
import { normalizeOpenApiForSdk } from '../scripts/lib/sdk-openapi';
import { buildOpenApiDocument, buildPublicOpenApiDocument } from '../src/lib/api/openapi';
import { normalizeOpenApiDocument, normalizePublicOpenApiDocument } from '../src/lib/api/openapi/normalize';
import { ConfigurationError, parseConfig, readConfigVar } from '../src/lib/config';
import { isDevelopmentEnv, isProductionEnv, readTrimmedEnv } from '../src/lib/config/env-parse';
import { getAppOrigin, isGoogleSignInEnabled } from '../src/lib/auth/oauth';
import { readableSessionCookieNames, sessionCookieName } from '../src/lib/auth/session-cookie';
import { siteOrigin } from '../src/lib/auth/mail-config';
import { isBillingConfigured, readBillingConfig } from '../src/lib/billing/config';
import { PACKAGE_SIZES, SUBSCRIPTION_SIZES, priceIdVariable } from '../src/lib/billing/credits';
import { siteMetadataBase } from '../src/i18n/metadata';
import { getMaxInMemoryBytes } from '../src/lib/storage/errors';
import { isSftpDevAllowlisted } from '../src/lib/storage/adapters/sftp';
import { isDevAllowlistedEndpoint } from '../src/lib/storage/adapters/http-guard';
import { readWatchedSourcesPollSettings } from '../src/lib/watched-sources/poller';
import { fileConfinementDisabled, procHidingDisabled, strictSandboxEnabled } from '../src/lib/security/process-sandbox';
import { assertSealingKeyConfigured, SealingKeyConfigError } from '../src/lib/security/job-secret-seal';
import { sandboxLauncherEnabled } from '../src/lib/security/sandbox-launcher';
import { get7zBinaryPath } from '../src/lib/conversions/archive-common';
import { ocrPageBudgetMs } from '../src/lib/conversions/ocr-work-budget';
import { ocrPageConcurrency } from '../src/lib/conversions/ocr-page-batch';
import { pdfTextDeadlineMs } from '../src/lib/conversions/pdf-text-host';
import { onnxHelperThreadLimit, onnxOcrModelDirectory, onnxOcrSwitchedOff } from '../src/lib/conversions/ocr-onnx-helper';
import { onnxLayoutEnabled, onnxLayoutModelDirectory } from '../src/lib/conversions/ocr-layout-onnx-helper';
import { imageFetchEnabled } from '../src/lib/conversions/html-image-fetch';
import { qpdfRunnerEnabled } from '../src/lib/conversions/pdf-postprocess/qpdf-runner';
import { websiteCaptureEnabled } from '../src/lib/capture/capture-enabled';
import { resetNativeBinaryCache, resolveBinaryFor, resolveNativeBinary } from '../src/worker/engines-binary';
import { pdfPageConcurrencyLimit } from '../src/worker/poppler-ppm';

const REPO_ROOT = path.resolve(__dirname, '..');

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith('@/')) {
    base = path.join(REPO_ROOT, 'src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function collectRuntimeImports(filePath: string): string[] {
  const source = fs.readFileSync(filePath, 'utf-8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  sf.forEachChild((node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly) return;
      if (
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings) &&
        !node.importClause.name &&
        node.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
  });
  return specifiers;
}

function traceRuntimeGraph(entryRelPath: string): { files: Set<string>; nodeBuiltins: string[] } {
  const entry = path.join(REPO_ROOT, entryRelPath);
  const visited = new Set<string>();
  const nodeBuiltins: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const spec of collectRuntimeImports(current)) {
      if (spec.startsWith('node:')) {
        nodeBuiltins.push(`${path.relative(REPO_ROOT, current)} -> ${spec}`);
        continue;
      }
      const target = resolveLocalImport(current, spec);
      if (target && !visited.has(target)) queue.push(target);
    }
  }
  return { files: new Set([...visited].map((f) => path.relative(REPO_ROOT, f))), nodeBuiltins };
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('P0-03 & P0-05 follow-up verification', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetNativeBinaryCache();
  });

  describe('P0-03: internal full spec (/api/openapi.json) normalization and idempotency', () => {
    it('serves normalized full spec without $id/easyconvert.local/header-const while retaining x-internal routes', async () => {
      const fullRes = await getFullOpenApiJson();
      expect(fullRes.status).toBe(200);
      const fullText = await fullRes.text();
      expect(fullText).not.toContain('easyconvert.local');
      expect(fullText).not.toContain('"$id"');

      const fullDoc = JSON.parse(fullText) as {
        paths: Record<string, Record<string, { 'x-internal'?: boolean; parameters?: Array<{ in?: string; schema?: { const?: unknown } }> }>>;
        components: { schemas: Record<string, Record<string, unknown>> };
      };
      expect(Object.keys(fullDoc.paths)).toContain('/api/auth/login');
      expect(fullDoc.paths['/api/auth/login'].post?.['x-internal']).toBe(true);
      expect(fullDoc.components.schemas.AudioChannels).toBeDefined();
      expect(fullDoc.components.schemas.ChannelsOfAudio).toBeDefined();
      expect(fullDoc.components.schemas.AutocadVersion).toBeDefined();

      const headers = Object.values(fullDoc.paths)
        .flatMap((item) => Object.values(item))
        .flatMap((op) => op.parameters ?? [])
        .filter((p) => p.in === 'header');
      expect(headers.some((h) => h.schema?.const !== undefined)).toBe(false);

      const publicRes = await getPublicOpenApiJson();
      expect(publicRes.status).toBe(200);
      const publicDoc = JSON.parse(await publicRes.text()) as { paths: Record<string, unknown> };
      expect(Object.keys(publicDoc.paths)).not.toContain('/api/auth/login');
      expect(publicDoc).toEqual(buildPublicOpenApiDocument());
      expect(publicDoc).toEqual(normalizeOpenApiForSdk(buildOpenApiDocument()));
    });

    it('keeps normalizeOpenApiDocument and normalizePublicOpenApiDocument idempotent without mutating input', async () => {
      const full = buildOpenApiDocument();
      const snapshot = JSON.stringify(full);
      const normalizedFull = normalizeOpenApiDocument(full);
      expect(normalizedFull).toEqual(full);
      expect(JSON.stringify(full)).toBe(snapshot);

      const normalizedPublic = normalizePublicOpenApiDocument(full);
      expect(normalizePublicOpenApiDocument(normalizedPublic)).toEqual(normalizedPublic);
      expect(JSON.stringify(full)).toBe(snapshot);

      const validator = new Validator();
      const fullValidation = await validator.validate(full);
      expect(fullValidation.valid, JSON.stringify(fullValidation.errors)).toBe(true);
    });
  });

  describe('P0-05: Edge & Client bundle boundary isolation', () => {
    it.each([
      'src/middleware.ts',
      'src/lib/auth/session-cookie.ts',
      'src/lib/security/client-ip.ts',
      'src/lib/plan-limits.ts',
      'src/lib/conversions/image-input-limit-config.ts',
      'src/lib/config/env-parse.ts',
    ])('%s has zero transitive node:* imports and never pulls src/lib/config/index.ts or schema.ts', (entry) => {
      const { files, nodeBuiltins } = traceRuntimeGraph(entry);
      expect(nodeBuiltins).toEqual([]);
      expect(files.has('src/lib/config/index.ts')).toBe(false);
      expect(files.has('src/lib/config/schema.ts')).toBe(false);
    });

    it('bundles src/middleware.ts for an Edge-like runtime without resolving any node:* built-ins', async () => {
      const result = await esbuild.build({
        entryPoints: [path.join(REPO_ROOT, 'src/middleware.ts')],
        bundle: true,
        write: false,
        platform: 'neutral',
        mainFields: ['module', 'main'],
        format: 'esm',
        external: ['next/server', '#intl/middleware'],
        alias: {
          '@': path.join(REPO_ROOT, 'src'),
        },
        metafile: true,
      });
      const inputs = Object.keys(result.metafile.inputs);
      expect(inputs.some((f) => f.includes('src/lib/config/index.ts'))).toBe(false);
      expect(inputs.some((f) => f.includes('src/lib/config/schema.ts'))).toBe(false);
      expect(inputs.some((f) => f.startsWith('node:'))).toBe(false);
      expect(result.outputFiles[0].text).not.toMatch(/from\s+["']node:/);
    });
  });

  describe('P0-05: vi.stubEnv dynamic re-read regression across converted modules', () => {
    it('observes dynamic vi.stubEnv updates and restores cleanly on vi.unstubAllEnvs', () => {
      // Edge-safe env-parse helpers
      vi.stubEnv('NODE_ENV', 'production');
      expect(isProductionEnv()).toBe(true);
      expect(isDevelopmentEnv()).toBe(false);
      expect(sessionCookieName()).toBe('__Host-easyconvert_session');
      expect(readableSessionCookieNames()).toEqual(['__Host-easyconvert_session']);
      vi.stubEnv('NODE_ENV', 'development');
      expect(isProductionEnv()).toBe(false);
      expect(isDevelopmentEnv()).toBe(true);
      expect(sessionCookieName()).toBe('easyconvert_session');
      expect(readTrimmedEnv('APP_ORIGIN')).toBeUndefined();
      vi.stubEnv('APP_ORIGIN', '  https://edge.example.test  ');
      expect(readTrimmedEnv('APP_ORIGIN')).toBe('https://edge.example.test');
      expect(getAppOrigin()).toBe('https://edge.example.test');
      expect(siteOrigin()).toBe('https://edge.example.test');
      expect(siteMetadataBase()?.origin).toBe('https://edge.example.test');

      // Auth & billing
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('GOOGLE_CLIENT_ID', '');
      expect(isGoogleSignInEnabled()).toBe(false);
      vi.stubEnv('GOOGLE_CLIENT_ID', 'client-id-123');
      expect(isGoogleSignInEnabled()).toBe(true);

      vi.stubEnv('PRICING_ENABLED', 'true');
      vi.stubEnv('PADDLE_API_KEY', 'pdl_key');
      vi.stubEnv('PADDLE_WEBHOOK_SECRET', 'pdl_sec');
      vi.stubEnv('PADDLE_CLIENT_TOKEN', 'pdl_tok');
      vi.stubEnv('PADDLE_ENVIRONMENT', 'sandbox');
      for (const size of PACKAGE_SIZES) vi.stubEnv(priceIdVariable('package', size), `pri_pkg_${size}`);
      for (const size of SUBSCRIPTION_SIZES) vi.stubEnv(priceIdVariable('subscription', size), `pri_sub_${size}`);
      expect(isBillingConfigured()).toBe(true);
      expect(readBillingConfig()?.environment).toBe('sandbox');
      vi.stubEnv('PADDLE_ENVIRONMENT', 'invalid');
      expect(readBillingConfig()).toBeNull();

      // Storage, watched sources & adapters
      vi.stubEnv('MAX_IN_MEMORY_BYTES', '2048');
      expect(getMaxInMemoryBytes()).toBe(2048);
      vi.stubEnv('WATCHED_SOURCES_POLL_ENABLED', 'false');
      vi.stubEnv('WATCHED_SOURCES_POLL_TICK_MS', '5000');
      expect(readWatchedSourcesPollSettings()).toEqual({ enabled: false, tickMs: 5000 });
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv('BYOS_SFTP_DEV_ENDPOINT_ALLOWLIST', '127.0.0.1:2222');
      expect(isSftpDevAllowlisted('127.0.0.1', 2222)).toBe(true);
      vi.stubEnv('BYOS_HTTP_DEV_ENDPOINT_ALLOWLIST', '127.0.0.1:9000');
      expect(isDevAllowlistedEndpoint(new URL('http://127.0.0.1:9000/bucket'))).toBe(true);

      // Sandbox switches
      vi.stubEnv('STRICT_SANDBOX', 'true');
      expect(strictSandboxEnabled()).toBe(true);
      vi.stubEnv('SANDBOX_CONFINE_FILES', 'false');
      expect(fileConfinementDisabled()).toBe(true);
      vi.stubEnv('SANDBOX_HIDE_PROC', 'false');
      expect(procHidingDisabled()).toBe(true);
      vi.stubEnv('SANDBOX_LAUNCHER', 'off');
      expect(sandboxLauncherEnabled()).toBe(false);

      // Conversions & capture
      vi.stubEnv('EASYCONVERT_OCR_PAGE_BUDGET_MS', '2500');
      expect(ocrPageBudgetMs()).toBe(2500);
      vi.stubEnv('EASYCONVERT_OCR_PAGE_CONCURRENCY', '2');
      expect(ocrPageConcurrency(4)).toBe(2);
      vi.stubEnv('EASYCONVERT_PDF_TEXT_DEADLINE_MS', '4500');
      expect(pdfTextDeadlineMs()).toBe(4500);
      vi.stubEnv('EASYCONVERT_PDF_PAGE_CONCURRENCY', '3');
      expect(pdfPageConcurrencyLimit()).toBe(3);
      vi.stubEnv('EASYCONVERT_OCR_ONNX_THREADS', '2');
      expect(onnxHelperThreadLimit()).toBe(2);
      vi.stubEnv('EASYCONVERT_OCR_ONNX', 'off');
      expect(onnxOcrSwitchedOff()).toBe(true);
      vi.stubEnv('EASYCONVERT_OCR_ONNX_DIR', '/tmp/custom-ocr');
      expect(onnxOcrModelDirectory()).toBe('/tmp/custom-ocr');
      vi.stubEnv('EASYCONVERT_OCR_LAYOUT_ONNX', 'auto');
      expect(onnxLayoutEnabled()).toBe(true);
      vi.stubEnv('EASYCONVERT_OCR_LAYOUT_ONNX_DIR', '/tmp/custom-layout');
      expect(onnxLayoutModelDirectory()).toBe('/tmp/custom-layout');
      vi.stubEnv('HTML_IMAGE_FETCH', 'off');
      expect(imageFetchEnabled()).toBe(false);
      vi.stubEnv('QPDF_RUNNER', 'off');
      expect(qpdfRunnerEnabled()).toBe(false);
      vi.stubEnv('CAPTURE_WEBSITE_ENABLED', 'false');
      expect(websiteCaptureEnabled()).toBe(false);

      // Worker native binary resolution observes vi.stubEnv dynamically
      vi.stubEnv('SOFFICE_PATH', '/nonexistent/stubbed-soffice');
      expect(resolveNativeBinary('soffice')).toBeNull();
      vi.stubEnv('PANDOC_PATH', '/nonexistent/stubbed-pandoc');
      expect(resolveBinaryFor('pandoc')).toBeNull();

      // Unstub restores defaults cleanly
      vi.unstubAllEnvs();
      expect(getAppOrigin()).toBe('http://localhost:3000');
      expect(ocrPageBudgetMs()).toBe(10_000);
      expect(pdfTextDeadlineMs()).toBe(60_000);
      expect(imageFetchEnabled()).toBe(true);
      expect(websiteCaptureEnabled()).toBe(true);
    });
  });

  describe('P0-05: fail-closed parsing on malformed env values', () => {
    it('throws ConfigurationError on malformed integer/enum/absolute-path/boolean env vars instead of silent NaN or fallback', () => {
      vi.stubEnv('MAX_IN_MEMORY_BYTES', '100mb');
      expect(() => getMaxInMemoryBytes()).toThrow(ConfigurationError);

      // Startup parseConfig rejects malformed OCR limits fail-closed, while runtime getters clamp safely to built-in bounds.
      expect(() => parseConfig({ EASYCONVERT_OCR_PAGE_BUDGET_MS: 'not-a-number' })).toThrow(ConfigurationError);
      vi.stubEnv('EASYCONVERT_OCR_PAGE_BUDGET_MS', 'not-a-number');
      expect(ocrPageBudgetMs()).toBe(10_000);

      expect(() => parseConfig({ EASYCONVERT_OCR_PAGE_CONCURRENCY: '0' })).toThrow(ConfigurationError);
      vi.stubEnv('EASYCONVERT_OCR_PAGE_CONCURRENCY', '0');
      expect(ocrPageConcurrency(4)).toBe(4);

      vi.stubEnv('EASYCONVERT_PDF_TEXT_DEADLINE_MS', '-5');
      expect(() => pdfTextDeadlineMs()).toThrow(ConfigurationError);

      vi.stubEnv('EASYCONVERT_PDF_PAGE_CONCURRENCY', '2.5');
      expect(() => pdfPageConcurrencyLimit()).toThrow(ConfigurationError);

      vi.stubEnv('EASYCONVERT_OCR_ONNX_THREADS', 'abc');
      expect(() => onnxHelperThreadLimit()).toThrow(ConfigurationError);

      vi.stubEnv('WATCHED_SOURCES_POLL_TICK_MS', '50');
      expect(() => readWatchedSourcesPollSettings()).toThrow(ConfigurationError);

      vi.stubEnv('WATCHED_SOURCES_POLL_TICK_MS', '60000');
      vi.stubEnv('WATCHED_SOURCES_POLL_ENABLED', 'maybe');
      expect(() => readWatchedSourcesPollSettings()).toThrow(ConfigurationError);

      vi.stubEnv('HTML_IMAGE_FETCH', 'maybe');
      expect(() => imageFetchEnabled()).toThrow(ConfigurationError);

      vi.stubEnv('QPDF_RUNNER', 'maybe');
      expect(() => qpdfRunnerEnabled()).toThrow(ConfigurationError);

      vi.stubEnv('SANDBOX_LAUNCHER', 'maybe');
      expect(() => sandboxLauncherEnabled()).toThrow(ConfigurationError);

      vi.stubEnv('EASYCONVERT_OCR_ONNX', 'maybe');
      expect(() => onnxOcrSwitchedOff()).toThrow(ConfigurationError);

      vi.stubEnv('EASYCONVERT_OCR_LAYOUT_ONNX', 'maybe');
      expect(() => onnxLayoutEnabled()).toThrow(ConfigurationError);

      vi.stubEnv('PANDOC_PATH', 'relative/pandoc');
      expect(() => resolveBinaryFor('pandoc')).toThrow(ConfigurationError);

      vi.stubEnv('TUS_SKIP_LEGACY_OWNER_SCAN', 'yes');
      expect(() => readConfigVar('TUS_SKIP_LEGACY_OWNER_SCAN')).toThrow(ConfigurationError);
      vi.stubEnv('TUS_SKIP_LEGACY_OWNER_SCAN', 'TRUE');
      expect(readConfigVar('TUS_SKIP_LEGACY_OWNER_SCAN')).toBe(true);
      vi.stubEnv('TUS_SKIP_LEGACY_OWNER_SCAN', 'false');
      expect(readConfigVar('TUS_SKIP_LEGACY_OWNER_SCAN')).toBe(false);
    });

    it('preserves P7ZIP_PATH empty-string precedence over P7Z_PATH and job-secret-seal production checks during NEXT_PHASE', () => {
      // Explicit empty P7ZIP_PATH disables 7z even when P7Z_PATH points to an existing executable.
      vi.stubEnv('P7ZIP_PATH', '');
      vi.stubEnv('P7Z_PATH', process.execPath);
      expect(get7zBinaryPath()).toBeNull();

      // Job secret sealing must still enforce 32-byte production KEK validation even if NEXT_PHASE is set.
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('NEXT_PHASE', 'phase-production-build');
      vi.stubEnv('JOB_SECRET_KEK', 'too-short');
      expect(() => assertSealingKeyConfigured()).toThrow(SealingKeyConfigError);
    });

    it('keeps security kill-switches fail-closed when unrecognized values are stubbed at runtime', () => {
      vi.stubEnv('CAPTURE_WEBSITE_ENABLED', 'invalid');
      expect(websiteCaptureEnabled()).toBe(false);

      vi.stubEnv('SANDBOX_CONFINE_FILES', 'invalid');
      expect(fileConfinementDisabled()).toBe(false);

      vi.stubEnv('SANDBOX_HIDE_PROC', 'invalid');
      expect(procHidingDisabled()).toBe(false);

      vi.stubEnv('STRICT_SANDBOX', 'yes');
      expect(strictSandboxEnabled()).toBe(false);
    });
  });

  describe('P0-05: direct process.env access ratchet', () => {
    it('restricts direct process.env property/index/destructuring reads in src/ via TypeScript AST to justified non-convertible boundaries', () => {
      const ALLOWED_DIRECT_PROCESS_ENV_FILES = new Set([
        // Next.js Edge bundler static DCE guard (enforced by tests/instrumentation-edge-safe.test.ts)
        'src/instrumentation.ts',
        // Client bundle ('use client') Next.js/webpack DefinePlugin dead-code elimination guard
        'src/hooks/useClientQueue.ts',
        // Client bundle Next.js DefinePlugin compile-time NEXT_PUBLIC_* literal inlining
        'src/lib/client-errors/reporter.ts',
        // Client bundle Next.js DefinePlugin compile-time NEXT_PUBLIC_* literal inlining for optional cloud-drive pickers
        'src/lib/cloud-pickers/config.ts',
        // Pre-loadConfig bootstrap that loads .env.local into process.env via process.loadEnvFile
        'src/lib/config/load-local-env.ts',
      ]);

      const isProcessEnvExpression = (node: ts.Expression): boolean =>
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'process' &&
        node.name.text === 'env';

      const unexpected: string[] = [];

      for (const file of walkSourceFiles(path.join(REPO_ROOT, 'src'))) {
        const rel = path.relative(REPO_ROOT, file);
        if (ALLOWED_DIRECT_PROCESS_ENV_FILES.has(rel)) continue;
        const source = fs.readFileSync(file, 'utf-8');
        // Sound prefilter: a TypeScript AST node matching `process.env` must contain both substrings
        // `process` and `env` unless written with a Unicode identifier escape (`\u`). Skipping files
        // that lack either avoids parsing >1,000 unrelated files under CI coverage instrumentation.
        if ((!source.includes('process') || !source.includes('env')) && !source.includes('\\u')) continue;
        const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node): void => {
          if (
            (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
            isProcessEnvExpression(node.expression)
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            unexpected.push(`${rel}:${line + 1}: ${node.getText(sf)}`);
          } else if (
            ts.isVariableDeclaration(node) &&
            ts.isObjectBindingPattern(node.name) &&
            node.initializer &&
            isProcessEnvExpression(node.initializer)
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            unexpected.push(`${rel}:${line + 1}: ${node.getText(sf)}`);
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }

      expect(unexpected).toEqual([]);
    });
  });
});
