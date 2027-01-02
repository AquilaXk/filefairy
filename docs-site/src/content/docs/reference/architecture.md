---
title: Architecture
description: How requests flow through the Next.js web app, split Redis, sandboxed workers, native engines, and repository modules.
---

The web app (Next.js 15 App Router, TypeScript) validates requests, enforces burst and safety limits, and writes structured JSON logs (`LOG_LEVEL`). Persistent control-plane state (`REDIS_STATE_URL`) and volatile queues (`REDIS_QUEUE_URL`) can run on separate Redis instances. Workers run each job in an isolated sandbox and store objects on local disk, S3, OCI, or Bring Your Own Storage (BYOS).

## Engines and sandbox

- **CLI tools in namespace + Landlock sandboxes**: LibreOffice, FFmpeg, Poppler, Tesseract, 7-Zip, Calibre, veraPDF, Pandoc, QPDF, and LibRaw (`dcraw_emu`) run per job under `pid-init`. Each run uses isolated user, PID, and network namespaces with Linux Landlock file and `/proc` confinement. Supported kernels also enable Landlock ABI v4+ TCP denial and ABI v6 signal and abstract-socket scoping.
- **Website capture and offline Chromium (`native/capture-website`)**: Qt WebEngine renders public pages for `capture.website` inside a relay-only network namespace with Landlock file confinement. Opt-in `engine: "chrome"` HTML-to-PDF rendering runs inside the same driver in strict offline mode with zero network egress.
- **Image processing (`libvips`)**: `sharp` runs in-process by default, or inside the isolated `sharp-sandbox-helper` child process on Linux production containers (`SANDBOX_SHARP_HELPER=auto`).
- **OCR**: ONNX Runtime (`onnxruntime-node`) PP-OCRv5 mobile models work alongside Tesseract across 36 languages with automatic script detection.
- **Pure TypeScript engines and `cpu-pool`**: HWP 5.0 (OLE2 CFBF), BZip2, TrueType/OpenType font tables, B-spline and Bézier flattening, and Oklab/NeuQuant quantization run in TypeScript. Heavy binary codecs run on `cpu-pool` worker threads off the main event loop.

## Repository layout

```text
filefairy/
├── src/
│   ├── app/                 # Next.js pages and API routes
│   │   ├── [locale]/        # 5-locale UI (en, ko, es, de, fr): converter, /[slug], /api-docs, /job-builder, /status
│   │   └── api/             # convert, formats, tools/*, capture/*, queue, storage, keys, webhooks, health, v1/* (incl. v1/operations)
│   ├── components/          # Web workbench, Job Builder, and OpenAPI docs components
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 schema and paths
│   │   ├── conversions/     # Conversion engines, dispatchers, sharp-sandbox-helper, cpu-pool
│   │   ├── queue/           # Redis Lua queue, DAG scheduler, and worker presence
│   │   ├── storage/         # Local, S3, OCI, and BYOS storage backends
│   │   ├── registry.ts      # Canonical format definitions and option schemas
│   │   └── slug-parser.ts   # [source]-to-[target] route parser
│   └── worker/              # Queue worker entry point and sandbox launcher
├── packages/                # Standalone npm packages: filefairy-mcp, filefairy-archive, filefairy-format-signatures, filefairy-subtitles
├── native/                  # Native helpers: pid-init, capture-website, qpdf-runner, cad-convert
├── sdk/                     # 7 language SDKs (TS, Python, Go, PHP, Java, Ruby, .NET) and filefairy-cli
├── docs-site/               # Astro Starlight project and documentation site
├── deploy/                  # Deployment scripts, systemd units, and container configs
├── e2e/                     # Playwright end-to-end tests
├── bench/                   # Quality and speed benchmarks
├── docs/                    # Sharded policy decisions, deployment, configuration, generated stats
├── scripts/                 # Build, verification, and doc generation scripts
├── tests/                   # Vitest unit, integration, and drift tests
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

## Policy decisions

Output defaults, limits, engines, and quality gates are documented with rationale in [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md).
