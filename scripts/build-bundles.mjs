#!/usr/bin/env node
/**
 * Parallel manifest-driven esbuild bundler for worker, child-process, and admin-script entrypoints.
 *
 * Usage:
 *   node scripts/build-bundles.mjs --group worker
 *   node scripts/build-bundles.mjs --group web
 *   node scripts/build-bundles.mjs --group web --watch
 *   node scripts/build-bundles.mjs pdf-text-worker cpu-worker
 *   node scripts/build-bundles.mjs --list
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ALIAS = {
  'filefairy-archive': path.join(REPO_ROOT, 'packages', 'filefairy-archive', 'src', 'index.ts'),
  'filefairy-format-signatures': path.join(REPO_ROOT, 'packages', 'filefairy-format-signatures', 'src', 'index.ts'),
  'filefairy-internal': path.join(REPO_ROOT, 'packages', 'internal', 'src', 'index.ts'),
  'filefairy-mcp': path.join(REPO_ROOT, 'packages', 'filefairy-mcp', 'src', 'index.ts'),
  'filefairy-subtitles': path.join(REPO_ROOT, 'packages', 'filefairy-subtitles', 'src', 'index.ts'),
};

export const BUNDLE_MANIFEST = {
  // Child-process bundles shared by both web (`npm run build`) and worker (`npm run build:worker`) images.
  'raw-worker': {
    entry: 'src/worker/raw-decode-worker.ts',
    outfile: 'dist/raw-decode-worker.js',
    metafile: 'dist/raw-decode-worker.meta.json',
    groups: ['web', 'worker'],
  },
  'pdf-text-worker': {
    entry: 'src/lib/conversions/pdf-text-worker.ts',
    outfile: 'dist/pdf-text-worker.js',
    metafile: 'dist/pdf-text-worker.meta.json',
    groups: ['web', 'worker'],
  },
  'cpu-worker': {
    entry: 'src/lib/workers/cpu-worker.ts',
    outfile: 'dist/cpu-worker.js',
    metafile: 'dist/cpu-worker.meta.json',
    groups: ['web', 'worker'],
  },
  'image-fetcher': {
    entry: 'src/lib/conversions/html-image-fetch-child.ts',
    outfile: 'dist/html-image-fetch-child.js',
    metafile: 'dist/html-image-fetch-child.meta.json',
    groups: ['web', 'worker'],
  },
  'sandbox-launcher': {
    entry: 'src/lib/security/sandbox-launcher-child.ts',
    outfile: 'dist/sandbox-launcher-child.js',
    metafile: 'dist/sandbox-launcher-child.meta.json',
    groups: ['web', 'worker'],
  },
  'ocr-onnx-child': {
    entry: 'src/lib/conversions/ocr-onnx-child.ts',
    outfile: 'dist/ocr-onnx-child.js',
    metafile: 'dist/ocr-onnx-child.meta.json',
    groups: ['web', 'worker'],
  },
  'ocr-layout-onnx-child': {
    entry: 'src/lib/conversions/ocr-layout-onnx-child.ts',
    outfile: 'dist/ocr-layout-onnx-child.js',
    metafile: 'dist/ocr-layout-onnx-child.meta.json',
    groups: ['web', 'worker'],
  },

  // Worker daemon + worker-only sandbox helpers + production operator scripts bundled into `Dockerfile.worker`.
  'sharp-sandbox-child': {
    entry: 'src/lib/conversions/sharp-sandbox-child.ts',
    outfile: 'dist/sharp-sandbox-child.js',
    metafile: 'dist/sharp-sandbox-child.meta.json',
    groups: ['worker'],
  },
  worker: {
    entry: 'src/worker/index.ts',
    outfile: 'dist/worker.js',
    groups: ['worker'],
  },
  'erase-account': {
    entry: 'scripts/erase-account.ts',
    outfile: 'dist/erase-account.js',
    groups: ['worker', 'admin'],
  },
  'backfill-dlq-index': {
    entry: 'scripts/backfill-dlq-index.ts',
    outfile: 'dist/backfill-dlq-index.js',
    groups: ['worker', 'admin'],
  },
  'set-account-tier': {
    entry: 'scripts/set-account-tier.ts',
    outfile: 'dist/set-account-tier.js',
    groups: ['worker', 'admin'],
  },
  'confirm-account-email': {
    entry: 'scripts/confirm-account-email.ts',
    outfile: 'dist/confirm-account-email.js',
    groups: ['worker', 'admin'],
  },
  'grant-test-credits': {
    entry: 'scripts/grant-test-credits.ts',
    outfile: 'dist/grant-test-credits.js',
    groups: ['worker', 'admin'],
  },
  'set-account-suspension': {
    entry: 'scripts/set-account-suspension.ts',
    outfile: 'dist/set-account-suspension.js',
    groups: ['worker', 'admin'],
  },
  'cancel-job': {
    entry: 'scripts/cancel-job.ts',
    outfile: 'dist/cancel-job.js',
    groups: ['worker', 'admin'],
  },
  'count-accounts': {
    entry: 'scripts/count-accounts.ts',
    outfile: 'dist/count-accounts.js',
    groups: ['worker', 'admin'],
  },
  'grant-event-credits': {
    entry: 'scripts/grant-event-credits.ts',
    outfile: 'dist/grant-event-credits.js',
    groups: ['worker', 'admin'],
  },
};

function resolveTargets(argv) {
  const selected = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--watch') continue;
    if (arg === '--list') {
      for (const [name, spec] of Object.entries(BUNDLE_MANIFEST)) {
        console.log(`${name} [${spec.groups.join(', ')}] -> ${spec.outfile}`);
      }
      process.exit(0);
    }
    if (arg === '--group') {
      const group = argv[++i];
      if (!group) throw new Error('--group requires a group name (web, worker, admin)');
      let matched = 0;
      for (const [name, spec] of Object.entries(BUNDLE_MANIFEST)) {
        if (spec.groups.includes(group)) {
          selected.add(name);
          matched++;
        }
      }
      if (matched === 0) throw new Error(`Unknown bundle group: ${group}`);
      continue;
    }
    if (!(arg in BUNDLE_MANIFEST)) {
      throw new Error(`Unknown bundle target: ${arg}. Known targets: ${Object.keys(BUNDLE_MANIFEST).join(', ')}`);
    }
    selected.add(arg);
  }
  if (selected.size === 0) {
    for (const name of Object.keys(BUNDLE_MANIFEST)) selected.add(name);
  }
  return [...selected];
}

export async function buildBundles(targetNames) {
  fs.mkdirSync(path.join(REPO_ROOT, 'dist'), { recursive: true });
  await Promise.all(
    targetNames.map(async (name) => {
      const spec = BUNDLE_MANIFEST[name];
      const result = await esbuild.build({
        entryPoints: [path.join(REPO_ROOT, spec.entry)],
        bundle: true,
        platform: 'node',
        target: 'node24',
        outfile: path.join(REPO_ROOT, spec.outfile),
        packages: 'external',
        alias: WORKSPACE_ALIAS,
        metafile: Boolean(spec.metafile),
      });
      if (spec.metafile && result.metafile) {
        fs.writeFileSync(path.join(REPO_ROOT, spec.metafile), JSON.stringify(result.metafile), 'utf-8');
      }
    })
  );
}

export async function watchBundles(targetNames) {
  fs.mkdirSync(path.join(REPO_ROOT, 'dist'), { recursive: true });
  const contexts = await Promise.all(
    targetNames.map(async (name) => {
      const spec = BUNDLE_MANIFEST[name];
      const plugins = spec.metafile
        ? [
            {
              name: 'write-metafile',
              setup(build) {
                build.onEnd((result) => {
                  if (result.metafile) {
                    fs.writeFileSync(path.join(REPO_ROOT, spec.metafile), JSON.stringify(result.metafile), 'utf-8');
                  }
                });
              },
            },
          ]
        : [];
      const ctx = await esbuild.context({
        entryPoints: [path.join(REPO_ROOT, spec.entry)],
        bundle: true,
        platform: 'node',
        target: 'node24',
        outfile: path.join(REPO_ROOT, spec.outfile),
        packages: 'external',
        alias: WORKSPACE_ALIAS,
        metafile: Boolean(spec.metafile),
        plugins,
      });
      await ctx.watch();
      return ctx;
    })
  );
  console.log(`[build-bundles] Watching ${targetNames.length} bundle(s)...`);
  const shutdown = async () => {
    await Promise.all(contexts.map((ctx) => ctx.dispose()));
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const targets = resolveTargets(argv);
  if (argv.includes('--watch')) {
    watchBundles(targets).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
  } else {
    const startedAt = Date.now();
    buildBundles(targets).then(
      () => {
        console.log(`[build-bundles] Built ${targets.length} bundle(s) in ${Date.now() - startedAt}ms.`);
      },
      (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    );
  }
}
