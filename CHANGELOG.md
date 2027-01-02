# Changelog

All notable changes to FileFairy are recorded here. The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html) as set out in entry 122 of `docs/policy-decisions.md`: one version per production deploy, beta releases are `0.y.z`, and `1.0.0` comes when every conversion feature and the frontend are complete. Each deploy moves the `Unreleased` entries under its version and date.

## [0.17.9] - 2027-01-03

### Changed

- Suspend all pricing plans and billing routes by default (`PRICING_ENABLED=false`, policy 660): `/pricing` returns HTTP 404, `/api/billing/status` reports `enabled: false`, and `/api/billing/{checkout,portal,webhook}` return HTTP 503 while keeping payment modules dormant for future reactivation.
- Unlock completely free unlimited conversions with no daily credit quota blocking anonymous or signed-in callers (`GET /api/keys/usage` reports `unlimited: true`, `GET /api/v1/operations` reports `baseWeight: 0` across all 40 DAG operations, signed-in max file size rises to 10 GiB with 1 GiB retained for anonymous uploads, concurrency rises to 25, async processing timeout rises to 60 min, API key burst rises to 100/20s, and queue priority unifies to `1`) while retaining all DoS and fail-closed safety bounds.
- Remove pricing navigation links, footer refund links, sitemap pricing entries, tier badges, credit meters, and upgrade prompts across all 5 UI locales (`en`, `ko`, `es`, `de`, `fr`), API documentation, OpenAPI schemas, and generated TypeScript/Python SDKs.
- Refresh `README.md`, `README.ko.md`, `docs-site` content, and all 14 `docs-site/public/media/*` workspace screenshots and demo videos to match the current free-mode UI and feature set.

### Fixed

- Return a plain `unlimitedQuotaUsage()` object (and strip the non-enumerable `QUOTA_ALLOWANCE_SYMBOL` when pricing is enabled) in `loadDashboardSnapshot` so Server-to-Client Component serialization in `/dashboard` emits zero runtime warnings and matches `GET /api/keys/usage`.

## [0.17.0] - 2026-12-29

### Added

- New FileFairy logo artwork across the web app icon, Open Graph brand mark, docs-site favicon and logo, demo media, and workspace screenshots.
- Vertical CJK/Korean OCR language packs bundled in the worker and web images, with image-to-PDF deskew enabled by default.

### Fixed

- Vietnamese OCR routing, 1-bit scan duplicate removal, and column, table, and Arabic OCR hardening.
- Multi-column bordered tables no longer split rows incorrectly during OCR gutter detection.

## [0.15.7] - 2026-12-25

### Added

- Advertise `pdf -> json` (structured OCR JSON v1.0) in the format registry, `/api/formats` pair schemas, OpenAPI/SDK docs, and workbench options with page selection and text-layer/OCR parity alongside `hocr` and `alto` (policy 621).

### Fixed

- Normalize visual left-to-right Arabic PP-OCRv5 (`rec-arabic.onnx`) predictions back to logical RTL order (`pred_reverse`) while preserving contiguous Latin/digit runs and per-word visual bounding boxes across searchable PDF, ALTO, hOCR, JSON, and plain text outputs (policy 621).
- Defer the initial and periodic retention sweeps in `startRetentionSweep` while the `RedisRetentionLedger` client is still connecting and trigger immediately on `ready`, eliminating startup `Stream isn't writeable and enableOfflineQueue options is false` warnings while still logging runtime Redis errors (policy 621).
- Apply `DEFAULT_THUMBNAIL_EDGE_PX` (256 px) in `thumbnailPlan` only when both `width` and `height` are omitted so single-axis `create-thumbnail` requests scale proportionally to the requested edge without clamping the omitted axis to 256 px (policy 621).
- Allowlist `passwordprotected` in `HARMLESS_KEY_NAMES` (`src/lib/security/redact.ts`) so `"PDF is password-protected: the password is missing or incorrect."` is not over-redacted to `"***"` while credential key/value pairs remain masked (policy 621).
- Decode Nikon COOLSCAN / LS-series uncompressed 3-channel RGB TIFF-NEF film scans directly from their validated full-resolution SubIFD (preserving pixel depth, orientation, and embedded ICC profiles) to fix LibRaw's 8-bit whiteout and double-gamma bug while keeping all Bayer camera RAW files byte-for-byte on `dcraw_emu` (policy 622).

## [0.15.6] - 2026-12-25

### Added

- Multilingual Apache-2.0 PP-OCRv5 mobile ONNX recognizers (`rec-cjk`, `rec-latin`, `rec-arabic`, `rec-eslav` + paired dictionaries from `RapidAI/RapidOCR` `v3.10.0`, SHA-256 pinned) lazy-loaded per script in `ocr-onnx-child`, plus explicit `tesseract-ocr-osd` pinning in `Dockerfile.worker` (policy 620).
- Expanded OSD script auto-detection (`Hangul`, `Japanese`, `Han`, `Arabic`, `Cyrillic`, `Hebrew`, `Devanagari`, `Greek`, `Thai`, `Tamil`, `Bengali`, `Latin`) for `ocrLanguage: 'auto'`, clean-room borderless OCR table column recovery, structured OCR JSON v1.0 output (`targetFormat: 'json'` with `ocrEnabled: true`), and additive `ocrEngine`/`ocrConfidence` API fields and `X-Ocr-Engine`/`X-Ocr-Confidence` response headers (policy 620).
- Web UI OCR controls for all 36 production languages plus `auto`, `ocrMode` (`skip_text`, `redo`, `force`), and `ocrDetectOrientation`, with warm same-language worker reuse in browser Edge OCR (policy 620).

### Fixed

- `Dockerfile.web` (`webslim`) ships the 36 `Architecture: all` `.traineddata` packs and `osd` with zero native binaries, fixing `/api/v1/ocr/languages` reporting 0/124 installed and browser Edge OCR 404 asset fetches (policy 620).
- Searchable PDF invisible text layers emit RTL runs in UAX #9 visual order (`bidi-js`, fixing reversed Arabic words), bound trailing word spaces and CJK spacing cleanly, and attach an explicit Flate `/CIDToGIDMap` stream (policy 620).
- ONNX OCR maps rotated (`quarterTurn`) and `>16 MP` downscaled coordinates back to source image space, rotates vertical crops 90 degrees, re-evaluates ONNX eligibility after `auto` language switches, preserves JPEG encoding on EXIF rotation, and fixes `OnnxOcrPool` boot-abort and idle-kill races (policy 620).
- Explicit `ocrDetectOrientation: true` applies lossless PDF `/Rotate` on single- and multi-image sandwich PDFs (fixing scrambled 90-degree scans), `applySanitizedOcrOptions` preserves `ocrDeskew`, `cbz`/`cbr`/`cb7`/`cbt`/`cbc -> pdf` honors `ocrEnabled: true`, multi-page TIFF OCR runs bounded multi-page recognition, `ocr -> md`/`html` omits full-page base64 scan backdrops, `ocr-osd` forwards `AbortSignal`, dark-mode/transparent-alpha pages normalize polarity, `ocr-preprocess` eliminates redundant PNG decode overhead, `redo` skips purely digital pages pre-OCR and traverses Form XObjects, `ocr-neural` preserves repeated Jamo and paragraph breaks, and local OCR test helpers align with production tessdata paths (policy 620).

## [0.15.5] - 2026-12-25

### Security

- Google OAuth sign-in enforces enabled TOTP two-factor authentication through a 300 s HttpOnly challenge cookie and `/auth?twoFactor=1` redirect instead of issuing a session cookie directly (policy 619).
- `/api/auth/email-change` rate-limits attempts and requires reauthentication before looking up email addresses, sends verification mail for all providers, aligns `CLAIM_UNVERIFIED_FOR_PURGE_LUA_SCRIPT` with explicit `emailVerified: false` on Google accounts, and restricts `handOverUnverifiedAccount` to newly registered unverified accounts (policy 619).
- TOTP secrets (`twoFactorPendingSecret` and `twoFactorSecret`) are encrypted at rest with AES-256-GCM (`enc:totp:v1:`) with legacy plaintext fallback, and `2fa/enable`, `2fa/verify`, and `2fa/disable` enforce atomic replay protection in Redis Lua (policy 619).
- Sensitive API route logs use shared `formatSafeLogError` redaction without dumping raw error objects, `/api/v1/storage/credentials` enforces bounded JSON reads and RFC 9457 500 responses, and `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` enforce mutual configuration requirements (policy 619).

### Fixed

- `Dockerfile.web` passes `--keepAliveTimeout 65000` to `next start` above Nginx's 60 s upstream keepalive, `docker-compose.prod.yml` adds `--no-appendfsync-on-rewrite yes` to Redis, `deploy/oci/deploy.sh` fixes `COMPOSE_PROFILES` trailing-whitespace trimming and monitoring metrics host binding, and `DistributedBullMQAdapter` logs DLQ/JSON errors while deferring initial worker polling until Redis is ready (policy 619).
- `bindRetentionStorage` uses a `globalThis` symbol singleton so Next.js route chunks share the bound storage provider and extend TTLs for held job inputs, `tryExtractRarWithUnrar` and `tryRepairZipWithCli` run asynchronously inside `launchSandboxedBinary`, `OcrWorkerPool` silences routine Tesseract WASM log spam, `POST /api/v1/jobs/[id]/retry` enforces admission, sandbox verification, mode matching, task-driven targets, and safe webhook secret handling, and `/api/v1/convert` attaches `RateLimit-*` headers on HTTP 422 option refusals (policy 619).
- `ToolOptionsModal` aligns the PDF copy-permission default (`extract: false`) with `protect.ts` and treats cleared watermark number fields as `undefined`, `ToolPageView` permits `unlock-pdf` with `confirmEditRights: true` without a user password, `web-tool-ops.ts` threads `AbortSignal`, checks `MAX_TOOL_OUTPUT_BYTES` via `stat` before `readFile`, cleans temp outputs in `try/finally`, and caps metadata arrays at 64 items, `page-ops.ts`/`protect.ts` forward `AbortSignal` to `qpdf`, and `POST /api/v1/webhooks/[id]/test` enforces a 10 s per-subscription cooldown (policy 619).
- `tests/compose-hardening.test.ts` passes `--env-file /dev/null` so local `.env` secrets never leak into test output, `tests/ci-parity-families.test.ts` ignores gitignored local files, `.github/workflows/e2e-browser.yml` enforces `npm ci --ignore-scripts` and aligns the Redis digest, SDK manifests align on `1.0.1`, `tests/sdk-multilang.test.ts` fails closed under `ORACLE_STRICT_MODE=1`, stale parity gap entry 469 is removed, and `.github/ci/test-durations.json` is refreshed (policy 619).

## [0.15.4] - 2026-12-23

### Fixed

- Image library pipelines are bounded to the job deadline (the remaining time less 2 s headroom, clamped to 1 through 3600 s) through the conversion's AsyncLocalStorage deadline, so a stuck native decode or encode fails and frees the worker instead of outliving the request (policy 616).
- The synchronous conversion deadline default drops from 120 s to 90 s, below both the CDN's 100 s first-byte timeout and the 120 s proxy read timeout, so the application answers 504 before the edge closes the connection with 524; longer conversions use the queued API (policy 616).
- The local tool job cancellation test now waits for the simulated DELETE cancellation to finish before reading the job status, removing the CI race where the job was read while still running.

## [0.15.3] - 2026-12-22

### Added

- Production probe samples for 69 previously missing formats across archive, data, document, ebook, image, media, raw and spreadsheet categories, filled with deterministic golden fixtures and manifest entries.
- Audio-bearing golden video fixtures for AVI, DV, M4V, MOV and SWF sources, so all 3,149 advertised pairs have a suitable probe sample; the weekly probe reports 0 pairs without a sample.
- Full-size camera RAW probe samples: weekly and manual runs allow camera RAW files up to 64 MiB (matching the 64 MiB single-request limit) and the HTTP response bound rises to 256 MiB for large developed pictures; the probe cache key includes the camera RAW fixture manifest (policy 611).

### Fixed

- Concurrent animated GIF encoding reads fresh frame buffers directly when the image library writes the requested palette, avoiding a full-frame copy per in-flight frame and keeping oriented animation peak memory within the 512 MiB budget margin.
- PDF page loops now allow `max(60 s, 3 s x pages)` and the regression corpus deadline grows with the page count for PDF-to-raster jobs (92-page `gd-224106.pdf` to AVIF receives 456 s), so loaded shared runners no longer refuse long valid PDF page loops at 180 s (policy 612).
- The CI setup contract test matches the isolated LibreDWG build task order, so the scheduled full test suite passes.
- The production probe accepts the committed animated WebP fixture from its RIFF/ANIM container when the QA runner's FFmpeg 6.1 ffprobe reports zero dimensions, so the weekly probe includes all 3,149 advertised pairs with 0 pairs without a sample.

## [0.15.2] - 2026-12-22

### Added

- MCP server package `filefairy-mcp` with stdio JSON-RPC tools for listing formats, converting files, creating, waiting for and cancelling jobs, and downloading results, redacting API keys from responses.
- Account webhook subscriptions (`/api/v1/webhooks` CRUD, test delivery, delivery history and a dashboard panel) with event filters, pause toggle, signing secrets and durable outbox delivery; SDKs and OpenAPI updated.
- Account security controls: TOTP two-factor setup, enable, verify and disable, re-authentication, and email address change with confirmation.
- Utility web tools: image resize and crop, EXIF removal, audio trim and extraction, and video trim.
- Per-pair option schemas and worker engine versions on `GET /api/formats`, `POST /api/v1/jobs/{id}/retry` to re-run failed jobs without re-uploading inputs, and shared retry and error helpers across the TypeScript, Python and CLI SDKs.
- Public `/status` page, expanded Prometheus alerts (Redis availability and memory, host disk usage, web down or restart loop, client crash reports, auth mail budget warning), host disk metrics script, and the zero-downtime deploy design with `deploy/oci/nginx-switch-upstream.sh`.
- Co-installed engine version discovery under `/opt/easyconvert/engine-versions`: installed versions are reported by `/api/formats` and selectable per request.

### Changed

- Speed paths: PDF layout table and paragraph handling including stacked-equation delimiter fitting, indexed PNG deflate, and refreshed LibRaw HE and LibreDWG pins; the LibreDWG cold build drops unused modules and uses `-O1` with cached downloads.
- Web app manifest and theme color, localized manifest description, dashboard fetch-once data loading for webhooks and deliveries, and translated webhook feedback.
- SDK module path alignment and shared retry and error helpers, plus host operations helpers: `deploy.sh strip-host-settings`, the fail-closed purge settings check, and `npm run check:libreoffice`.

### Fixed

- All 21 quality-gate misses from the v0.15.1 QA probe (policy 607): unhealthy short or cut media samples are excluded in favor of representative samples or new 2 s golden fixtures, and same-format JPEG pairs use a colour photograph; thresholds and baseline unchanged.
- CI shard contract failures: engine-missing refusal and typed failure status helpers, XLSX element bounds and PDF OCR scaling tests, SDK Python retry contracts, hardened tool downloads against resets, and faster LibreDWG setup.
- Webhook delivery logs keep a cloned payload, the in-memory graph scheduler returns the state as created while queued nodes activate, and the edge-safe instrumentation list covers the Redis metrics sampler.

## [0.15.1] - 2026-12-22

### Changed

- Feature packages own their sources and the app imports them through npm workspaces (policy 605), replacing the reverse re-export structure.

### Fixed

- Auth navigation flicker between sign-in, sign-up, and the dashboard: route-level loading states and render-time tab selection stop the previous screen standing in during transitions.
- All 23 failing pairs from the v0.15.0 full QA sweep (policy 606): valid probe samples for empty-template CAD, SVG fonts, empty-sheet spreadsheets, and TOML-shaped JSON/YAML, plus direct comic-page OCR that halves large comic OCR time.
- Deploy and boot checks: nginx site drift fails closed before deploy, the boot check accepts the streamed auth redirect, sets trusted proxies for its own environment, and the OCR helper confinement allows workspace package sources.

## [0.15.0] - 2026-12-21

### Added

- Clean-room MicroType Express (MTX) EOT font decompressor (`font-eot-mtx.ts`, following the W3C MTX specification) with XOR-0x50 decryption and strict stream, table, glyph, and point bounds, alongside a clean-room Classic HFS disk image reader (`archive-hfs-reader.ts`) with B-tree cycle and node caps, MacRoman filename decoding, resource-fork stream counting, and empty-volume packing (policy 601).
- Full QA coverage for all 62 previously untested format pairs via committed golden fixtures (`pcd`, `spx`, `azw4`, and MacBinary font `bin`), a pinned `cavs` sample, and remote-manifest fallback selection in the production probe.
- Static anti-cheat guard rule `G8-SECRET-LITERAL` to reject secret-shaped literals in source and test files with redacted diagnostics.

### Changed

- Deep review 2 API, DX, and client updates across 46 items (17 P0, 23 P1, 6 P2): self-contained normalized `/api/openapi.json` and `/api/v1/openapi.json` documents, top-level `sourceUrl` on `POST /api/v1/jobs`, unified upload responses and structured error contracts, `X-Request-Id` propagation, case-insensitive `Bearer` parsing, fail-closed environment parsing with a direct `process.env` ratchet, cross-SDK and CLI parity (TUS offset validation, retry routing, `204 No Content` handling, response typing, and options), lazy i18n loading, auto-discovered Redis test suites, and URL/TLS/AUTH support in `worker-healthcheck.js`.
- Deep review 2 store, queue, and engine optimizations: eliminated redundant per-request quota and user lookups, lightweight `/api/v1/jobs/[id]/wait` polling, bounded quota Lua loops with O(1) holds and capped charge logs, pipelined multipart part admission, batched watched-source `HMGET` and deduplicated remote `stat` calls, O(1) `findApiKeyById`, split TUS session storage with batched remote sweeps, parallel webhook outbox draining, coalesced `CredentialsVault` and sharded `RedisKeyStore`, bounded queue/DLQ/graph queries, `qpdf-runner` bounded drain and exact scratch wiping, and inner-loop optimizations across spreadsheet DAGs, PDF layout and redaction, ACE Blowfish, Zstd dictionary matching, Parquet, RAW10 demosaicing, TOML, Bzip2, font outlines, PPTX scenes, text shaping, format signatures, and XML SAX parsing.

### Fixed

- Production QA defects on deploy and edge routing (2 items): `deploy-oci.yml` now runs the fail-closed `check-staged` preflight on both deploy and rollback while keeping `stage` root-only (not in sudoers, refused for `easyconvert-deploy`), so host manifests under `/opt/easyconvert/{bin,source}` are synchronized only by a root operator before the deploy job runs, and `deploy/oci/nginx-easyconvert.conf` drops trailing slashes on `/api/v1/signed-urls` and `/api/v1/watched-sources` prefix locations to stop 301/308 redirect loops.
- All 50 previously failing QA format pairs (policy 601): MTX-compressed EOT fonts, Classic HFS disk images, SVG/SVGZ `href`/`xlink:href` gradient template chains (bounded to 16 hops with cycle detection), `emf`/`wmf` picture-region fallback for valid visual features, `dxf` `<text>` outlining and outline-only paint servers while keeping dangling `url(#missing)` references fail-closed, deterministic clean corpus samples (`clip.m2ts`, `scan.jpeg`, `table.dif`), video stream suitability and `sample_rate=0` audio checks in the production probe, and exclusion of known-damaged regression fixtures from probe selection.
- Deep review 2 correctness defects: CORS `Idempotent-Replayed` header typo and 14 exposed/allowed v1 CORS headers, signed-URL origin and status alignment, strict query and payload validation, webhook queue owner resolution across nested `options.ownerUserId`, and retention ledger real-time expiry pruning.

### Security

- Replaced secret-shaped dummy values across test suites with non-matching placeholders so automated secret scans do not emit false positives, enforced by the `G8-SECRET-LITERAL` static guard.

## [0.14.0] - 2026-12-20

### Added

- Clean-room DWFx (ECMA-388 OpenXPS OPC) and DWF 6 ePlot writers in process for 2D CAD sources (`dxf`, `dwg`, `dgn`, `dws`, `dwt`, and `dwf`/`dwfx` cross-conversion), adding 12 pairs (3,149 total) with fail-closed geometry and layout bounds (policy 597).
- Four-axis QA diversity corpus (52 deterministic fixtures across all 13 format categories covering size, encoding, boundary, and corrupt inputs expecting typed 4xx refusals), post-deploy full QA triggers, per-run credit budget caps with retry-safe settlement, and automated failure classification reports (policy 598).
- Static workflow lint checks, action pin digest verification, and automatic re-runs for unacquired CI runner jobs.

### Changed

- Impact-scoped CI sharding on pushes and pull requests using declarative path filters and duration packing (1 to 6 dynamic shards, automatic full promotion on shared or workflow changes, and strict commit gates), while keeping daily scheduled and manual full sweeps including browser E2E (policy 600).
- Deep review performance and architecture updates (P0 to P2): bounded LRU and async writes in shared object storage, async process-tree memory accounting with adaptive polling, memoized OpenAPI and sitemap generation with server-rendered API docs fields, single-RTT session reads and throttled key last-used writes, direct retained worker output without web re-PUT round trips, a shared Redis connection hub with pipelined heartbeats and graph/TUS operations, coordinated image thread budgeting, parallel GIF frame encoding, O(1) multiplexed job telemetry routing, bounded `Intl` formatter and worker-presence caches, parallel local checks (`npm run check`), and incremental anti-cheat caching.
- Structural and performance hardening across 22 items: 100-file batch limits with per-worker concurrency slots, fail-fast sibling cancellation, cumulative output byte caps, safe filename deduplication, RFC 9457 error responses, off-event-loop encrypted archives, indexed user job listings, corrected resource-class queue routing and tenant fairness accounting, unified retry policies across queue, capture, and tool jobs, indexed webhook outbox relays with a Redis-backed distributed circuit breaker and DLQ fallback, and web tool option schemas aligned with OpenAPI.

### Fixed

- Idempotency and concurrency gaps across 31 items: atomic webhook outbox cleanup without key-delete races, unique graph delivery IDs with TTLs, graceful worker shutdown awaiting quota commits, idempotent billing checkout with per-user distributed locking and remote state reconciliation, out-of-order billing refund buffering, compare-and-swap API key and account erasure guards, `Idempotency-Key` enforcement on resource creation, secret rotation, and sync tool routes, idempotent retries in all generated SDKs and CLI, lock-loss fencing (HTTP 499 with artifact rollback) before quota commits and retained writes, and fail-closed HTTP 503 responses with `Retry-After` when queue concurrency stores are unavailable.
- Nightly parity benchmarks now compare the pulled `:main` worker image against `HEAD` worker-runtime files and switch to the newest verified `sha-<commit>` worker image (matching both worker and web manifests and OCI revision labels) when `:main` is stale (policy 599).

### Security

- Queue payloads now seal conversion option secrets, batch error reports mask internal 5xx details, and edge reverse-proxy rules are tightened.

## [0.13.1] - 2026-12-20

### Fixed

- Conversion failure classes from the v0.13.0 full QA: TZST to ZST content type, MPE to MPG rewrap, SWF duration metadata, DjVu duplicate page reads, STEP/STP/IGS to single OBJ output, CBC to EPUB image-book path, PPTX slide text fallback, and clearer JSON to TOML guidance.
- CI tool setup: the ebook converter is fetched from its release assets instead of the slow origin host, with download caching and bounded retries.
- Residual CI failures: Semgrep parsing, CHM error wording for the new reader, and a ZIP timestamp comparison flake.

### Added

- Local pre-push CI checks for workflow and tool-setup changes.

## [0.13.0] - 2026-12-19

### Added

- Archive readers for ACE, ALZ, ARC and RZ sources, so every archive format the catalog lists can now be opened and converted; each reader runs under the same listing, size and ratio limits as the other archive readers, with typed errors for split volumes and unsupported methods.
- Image sources JPE, KDC, IIQ, JPF and PCD, and CAD sources DWFX, DWS, DWT and DGN (the DGN reader runs sandboxed with input, decompression and object limits). The registry now holds 333 formats.
- Extension aliases for common alternate spellings (jif, qt, mpe, wave, markdown, lzh, taz, tlz, tzst, hif, icb, vda, vst), accepted wherever a format extension is named.
- Same-format rewrap for SWF, DV, MXF and VOB sources.

### Changed

- The Markdown, plain text and HTML to LaTeX and Markdown to reStructuredText pairs now run pandoc 3.14, the reference converter's default engine version, with the delayed-footnote macro definitions carried in fragments that use them so table and caption footnotes compile in user documents.
- Registry MIME declarations for STEP, IGES and XPS now match the engine output (`model/step`, `model/iges`, `application/vnd.ms-xpsdocument`).

### Fixed

- Markdown sources with citation-shaped text no longer stall the pandoc reader: the citations extension is off and the engine time cap scales with input size.
- A flaky webhook event parity test now parses only candidate files, cutting its run time by most of an order of magnitude.

## [Unreleased]

The contents of the first production deploy (`v0.1.0`, a pre-release), summarised by area from the merged pull requests since the repository began.

### Added

- Conversion between 302 formats in 12 categories: images, documents, structured data, spreadsheets, presentations, archives, audio, video, e-books, fonts, CAD and vector graphics.
- PDF tools: text and layout extraction, watermark, protect, merge, unlock, compress, page operations and PDF/A, and tables written as the sheets of an XLSX or XLS workbook.
- OCR with hOCR and ALTO output, CJK and vertical text, deskew and multi-page documents.
- E-book writers for MOBI, AZW3, PDB, LRF and OEB, a RocketBook reader, XPS, DjVu, DWG, Visio, CorelDRAW and Type 1 font sources, and STEP and IGES writers.
- A public API with a single contract, job graphs with fan-out and fan-in, task chaining, cancellation, idempotency keys, presigned multipart and resumable (TUS) uploads, webhooks with rotating secrets and durable retries, API keys with scopes and rate-limit headers, and a generated SDK and OpenAPI document.
- Accounts with Google sign-in, a dashboard for API keys, usage metering and quotas.
- Local, S3-compatible and OCI object storage behind one streaming interface, with bring-your-own-storage credentials sealed in the job.
- The web interface: format pages with bidirectional conversion grids, and accessible FAQs.
- Production packaging for the shared OCI arm64 host: a web image on the worker image, a hardened Compose stack with hard CPU and memory limits and a capped scratch mount, an AppArmor profile, the nginx site, a manual deploy workflow with health and smoke checks, rollback and reconcile, and the operations guide `docs/deploy-oci.md`.
- A quality and speed gate on conversion changes, a nightly run on real-world files, a weekly 20,000-file corpus, and a record of every policy decision with its reasons in `docs/policy-decisions.md`.

### Changed

- Faster conversions on the speed rows: native zstd, bzip2, deflate and ZIP writers, faster AVIF, WebP and JPEG encoding, qpdf run by a native runner, and Parquet and CSV cells scanned a word at a time.
- Output closer to the reference tools: AVIF written as one tile at the reference settings, Opus and AAC encoded and resampled as the references do, DOCX, ODT and HTML pages laid out as the office suite draws them, and EMF, WMF, DXF and PostScript pages sized as the references size them.
- The worker image moves to Debian 13 and Node.js 24, and builds FFmpeg 9.0.2, libvips with its codecs at -O3, and a pinned 7-Zip and veraPDF.
- New code smells are gated by a shrinking baseline.

### Fixed

- Conversions that fabricated output now fail closed: no synthesised media, no placeholder glyphs and no invented formats, and empty or invalid output is refused with a typed error.
- Many real-file failures found by the nightly run: damaged and late-header PDFs, legacy Office and e-book sources, HEIC, JPEG 2000, PSD, XCF and RAW sources, rpm, deb, dmg and cab archives, and fonts, spreadsheets and CSV in legacy encodings.
- Bugs in text recovery from PDF fonts, annotation text, links and named destinations, tables, nested tables and page breaks in the in-process renderers.
- Flaky timing tests and CI failures, fixed at their cause.

### Security

- Every native conversion runs in a namespace sandbox with rlimits, a seccomp profile and no network; the strict sandbox answers 503 when it is unavailable, and the container runs read-only with all capabilities dropped.
- Archive bombs, decompression bombs, page bombs and pixel counts are bounded; zip-slip, 7z and encrypted ZIP extraction are contained; PDF passwords stay out of process arguments.
- Server-side request forgery is blocked in graph imports and exports, webhooks, SVG and HTML images; the SVG and HTML sanitisers are linear-time and neutralise external references; conversion options that name server files are refused on every route.
- Authentication fails closed: JWT, session revocation, OAuth with PKCE, API key scopes and hashing, a trusted-proxy resolver for client addresses, CSRF protection, and owner checks on every download and job input.
- Uploads are checked against their detected type, bounded by size, and limited to the session ids the store generated; playlist and reference media inputs are refused, and ffmpeg and ffprobe run in the sandbox.
- Dependencies are patched for the open advisories, third-party notices ship with the image, and a private vulnerability reporting policy is published.

## [0.11.1] - 2026-12-16

### Fixed

- ODD target Content-Type and the package `mimetype` entry now use the drawing template MIME type.
- Same-format audio and video conversions now return the registry MIME type instead of `application/octet-stream`.
- PDF to Markdown no longer escapes underscores inside words, so QA markers survive conversion.
- XLSX to XLS no longer refuses workbooks whose second sheet has an empty relationship id and no package part.
- The off-host Redis backup CLI no longer exits silently when the release is reached through a symlinked `current` directory; it now resolves the real path before deciding it is the main module.
- The CHANGELOG headings test now counts only the Unreleased section, so future release sections no longer break it.

### Changed

- Multi-page conversions to single-page targets are recorded as the intended ZIP-of-pages policy (policy 585).
- The Terms of Service now match the reference service's level: liability, termination, refunds and copyright are aligned, and event credit date-only expiries end at the end of the UTC day (policy 586).
- The off-host Redis backup privacy gate is recorded as satisfied and the runbook documents the host Node requirement (policy 326).

## [0.11.0] - 2026-12-16

### Added

- Mutation tests covering the archive extraction safety helpers, raising the kill rate from 0/24 to 24/24.

### Changed

- TODO.md is now local-only and no longer tracked in the repository.

### Fixed

- Production review medium issues: anonymous health probes lightened and edge cache headers added to public API responses; the /api-docs/jobs page payload reduced from 2.97 MB to 1.21 MB; sitemap.xml split into an index and 8 chunk files; GET /api/formats now honors the category filter.

## [0.12.0] - 2026-12-18

### Added

- Per-tenant queue fairness: waiting jobs are ordered by priority band, the owner's running jobs, and arrival, with caps on active jobs per tenant and on worker slots per tenant.
- Webhook outbox: job and graph events are recorded atomically with the job or graph state and delivered through one relay with sealed secrets and durable retries, so no event is lost when a process dies between recording and delivery.
- Off-host backup alerting: the backup script records success and freshness metrics, two alert rules page on backup failure and on the latest off-host backup being older than seven hours, and a weekly restore drill runs on a schedule.
- Conversion warnings now surface in batch ZIPs, web result rows, and graph results, and empty-output results are reported as warnings.
- Credit charge history is now append-only, and charged conversions are logged with their request, owner, and API key.

### Changed

- The job wait endpoint is capped at 90 seconds and wakes from conversion telemetry instead of polling.
- Nginx edge rate and connection limits now cover signed URLs, watched sources, BYOS, multipart uploads, auth, and Open Graph routes; manual watched-source polls run on the worker, and BYOS browser imports stream without double-buffering in web memory.
- Billing handles zero-decimal currencies correctly (17 ISO 4217 minor-unit-0 currencies), and payment verification is pinned by tests.
- The web UI shows conversion warnings as short localized sentences instead of raw engine messages.

### Fixed

- Graph settlements are attributed to their request and API key.
- Recurring CI and test failures fixed at their root causes, including a delayed-pop deadline defect, platform-dependent assertion messages, and timing assertions.
- Retention test storage is isolated per test file, and the test storage directory is no longer deleted while async file handles are open.
- The OCR table test reuses the product Tesseract reading, and shutdown reads fail as shutdown errors instead of helper-lost errors.
- The PDF redaction leak scan no longer trips on the random trailer ID.

### Security

- Debian security packages refreshed in the image builds.

[Unreleased]: https://github.com/AquilaXk/filefairy/commits/main
[0.15.3]: https://github.com/AquilaXk/filefairy/releases/tag/v0.15.3
[0.15.2]: https://github.com/AquilaXk/filefairy/releases/tag/v0.15.2
[0.15.1]: https://github.com/AquilaXk/filefairy/releases/tag/v0.15.1
[0.15.0]: https://github.com/AquilaXk/filefairy/releases/tag/v0.15.0
[0.14.0]: https://github.com/AquilaXk/filefairy/releases/tag/v0.14.0
[0.13.1]: https://github.com/AquilaXk/filefairy/releases/tag/v0.13.1
[0.13.0]: https://github.com/AquilaXk/filefairy/releases/tag/v0.13.0
[0.12.0]: https://github.com/AquilaXk/filefairy/releases/tag/v0.12.0
[0.11.1]: https://github.com/AquilaXk/filefairy/releases/tag/v0.11.1
[0.11.0]: https://github.com/AquilaXk/filefairy/releases/tag/v0.11.0
