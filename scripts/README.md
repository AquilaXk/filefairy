# Scripts Index

This directory contains build tools, CI guards, native-engine installers, fixture generators, verification probes, and production operator scripts.

## Build, test, and local development

- `build-bundles.mjs`: Parallel manifest-driven `esbuild` bundler for worker, child-process, and admin-script bundles (`npm run build:worker`, `npm run build:bundles`).
- `run-redis-tests.mjs`: Runs all Redis-backed Vitest suites serially against the shared Redis database (`npm run test:redis`).
- `generate-config-docs.ts`: Generates `docs/configuration.md` from the config schema (`npm run config:docs`).
- `generate-sdk.ts`: Generates and verifies the TypeScript SDK from the OpenAPI specification (`npm run sdk:generate`, `npm run sdk:check`).
- `registry-stats.ts`: Updates generated format-matrix statistics in documentation (`npm run docs:generate`).
- `subset-web-font.py`: Subsets web fonts to the glyphs used by the UI.
- `refresh-disposable-email-domains.mjs`: Updates the bundled disposable-email domain list.
- `capture-all-subpages.mjs`, `capture-local-fidelity.mjs`, `capture-redesign-artifacts.mjs`: Local Playwright screenshot capture utilities for visual reviews.

## CI guards and quality gates

- `guard-anti-cheat.ts` + `anti-cheat-baseline.json`: Static AST and regex guard enforcing test integrity, no circular mocks, no silent passes, no `node:`-free built-in imports, no scanner-triggering secret literals (`G8-SECRET-LITERAL`), and strict baseline ratcheting (`npm run guard:anti-cheat`).
- `guard-code-smells.ts`: ESLint-based code-smell ratchet against `.github/code-smell-baseline.json` (`npm run guard:code-smells`).
- `guard-lockfile-and-licenses.mjs`: Verifies `package-lock.json` integrity and allowed dependency licenses (`npm run guard:lockfile`).
- `guard-policy-decisions.mjs`: Enforces formatting and numbering invariants in `docs/policy-decisions.md` (`npm run guard:policy-decisions`).
- `third-party-notices.mjs`: Generates and checks `THIRD_PARTY_NOTICES.md` (`npm run licenses:generate`, `npm run licenses:check`).
- `generate-oxipng-notices.ts`, `generate-pandoc-notices.ts`, `generate-vtracer-notices.ts`: Notice generators for compiled Rust/Haskell native binaries.
- `ci-commit-gate.sh`: Local pre-push CI verification script.
- `ci-local-check.sh`: Local pre-push gate for CI changes (`npm run ci:local-check`): changed-path selection, workflow/action static checks, and isolated setup checks; `--all` forces all checks and `--live` probes the pinned download endpoint.
- `ci-workflow-check.mjs`: Static workflow/action YAML validator (parse errors, triggers, permissions, runner labels, job timeouts, pinned actions, and local `uses` targets).
- `ci-setup-isolated-check.sh`: Runs `ci-setup/install-tools.sh` in an isolated directory: task limits, calibre fetch budgets, bounded curl options, and stub-binaries scenarios for cache hits, retries, size limits, digest mismatches and budget capping.
- `ci-conformance-parts.mjs`: Partitions conformance suites across CI jobs.
- `ci-merge-lcov.mjs`: Merges shard LCOV coverage reports and enforces thresholds.
- `ci-parity-base-gate.mjs`, `ci-parity-families.mjs`, `ci-parity-policy.mjs`: Maps changed files to conversion families and enforces benchmark parity gates.
- `ci-test-shards.mjs`: Balances Vitest shards using `.github/ci/test-durations.json`.
- `check-built-statuses.mjs`: Verifies built Next.js routes and status codes.
- `check-libreoffice-backports.mjs`: Checks Debian trixie-backports LibreOffice and Orcus pins on `amd64` and `arm64` and the open LibreOffice security issues in `trixie` (`npm run check:libreoffice`; nightly `libreoffice-backports` job).
- `check-served-alternates.mjs`: Verifies served localized alternate links (`hreflang`).
- `run-mutation-check.ts`: Runs targeted mutation checks (`npm run test:mutation`).

## Production operations, verification, and container boots

- `boot-web-image.sh`, `boot-worker-image.sh`: Container boot helpers for verification runs.
- `worker-healthcheck.js`: Docker healthcheck script for worker containers.
- `run-canary-probe.mjs`: Synthetic public/authenticated health and conversion canary (`npm run canary:public`).
- `run-endurance-soak.ts`: Long-running queue and conversion soak harness.
- `verify-fullstack-http.mjs`, `verify-fullstack-stack.sh`: End-to-end verification against the full web + worker + Redis stack.
- `verify-imagemagick-policy.sh`: Verifies hardened ImageMagick policy rules inside the worker image.
- `verify-worker-container.sh`, `verify-worker-image-hardening.sh`: Verifies installed engines, sandboxing, and hardening inside `Dockerfile.worker`.
- `measure-redis-queries.ts`: Benchmarks Redis key-scan and queue query latency.

## Account and job administration

Bundled into `dist/` by `npm run build:worker` for production operator execution inside the worker container:

- `backfill-dlq-index.ts`: Backfills dead-letter queue index entries in Redis.
- `cancel-job.ts`: Cancels an active or queued conversion job by ID.
- `confirm-account-email.ts`: Marks an account email address verified.
- `count-accounts.ts`: Reports account counts and tier breakdowns.
- `erase-account.ts`: Permanently erases an account, files, keys, and billing state.
- `grant-event-credits.ts`: Grants event-based promotional credits to eligible accounts.
- `grant-test-credits.ts`: Grants test credits to a target account.
- `set-account-suspension.ts`: Suspends or reinstates an account.
- `set-account-tier.ts`: Updates an account's subscription tier.

## Corpus, fixtures, and benchmarks

- `ab-base-dependencies.sh`: Prepares dependencies in the `ab-base` checkout for A/B speed comparisons.
- `bench-in-worker-image.sh`: Executes benchmarks inside the built worker container image.
- `fetch-raw-fixtures.mjs`: Downloads RAW camera test fixtures (`npm run fixtures:raw`).
- `formula-speed.mts`: Microbenchmark for spreadsheet formula evaluation.
- `generate-golden-corpus.ts`: Generates synthetic golden conversion corpus (`npm run generate:corpus`).
- `generate-parquet-goldens.ts`: Generates Parquet conformance fixture files.
- `generate-pdf-colour-fixtures.ts`, `generate-pdf-structure-fixtures.ts`, `generate-pdf-text-fixtures.ts`: Generates PDF test fixtures.
- `prefetch-test-samples.ts`: Downloads and lists optional external test samples (`npm run prefetch:test-samples`, `npm run list:test-samples`).
- `realworld-manifest.ts`, `regression-corpus-manifest.ts`: Manifests for real-world and regression benchmark corpora.

## Native engine installers (`install-*.sh`)

Used by `Dockerfile.worker` and local Linux environments to build or install pinned native tools:

- `install-avifenc.sh`, `install-cadkit.sh`, `install-cjpegli.sh`, `install-djvulibre.sh`, `install-ffmpeg.sh`, `install-ghostxps.sh`, `install-libraw-he.sh`, `install-libredwg.sh`, `install-onnx-layout-model.sh`, `install-onnx-ocr-models.sh`, `install-oxipng.sh`, `install-pandoc.sh`, `install-quantizr-pixels.sh`, `install-verapdf.sh`, `install-vmaf.sh`, `install-vtracer-pixels.sh`, `install-vtracer.sh`.

## Helper directories

- `avifenc/`: Patch and wrapper assets for `avifenc`.
- `calibre-patches/`: Patches applied to Calibre in the worker image.
- `cjpegli/`: Build configuration and assets for `cjpegli`.
- `djvulibre-patches/`: Patches applied to DjVuLibre.
- `ffmpeg-patches/`: Patches applied to FFmpeg.
- `lib/`: Shared shell helper libraries (for example `djvulibre-gates.sh`).
- `oxipng-notices/`: License notice metadata for `oxipng`.
- `pandoc-notices/`: License notice metadata for `pandoc`.
- `quantizr-pixels/`: Native `quantizr` pixel helper crate and build metadata.
- `vtracer-notices/`: License notice metadata for `vtracer`.
- `vtracer-pixels/`: Native `vtracer` pixel helper crate and build metadata.
