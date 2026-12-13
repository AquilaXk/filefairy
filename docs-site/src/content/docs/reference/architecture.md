---
title: Architecture
description: How a request moves through the web app, the Redis queue, and the sandboxed workers, and how the repository is laid out.
---

The web app (Next.js 15 App Router, TypeScript) accepts a request and checks quota. Work is queued in Redis (Lua scripts), and workers run each conversion in a sandboxed child process. Objects live on local disk, S3, or OCI object storage.

## Engines

LibreOffice, FFmpeg, libvips, Poppler, Tesseract, 7-Zip, Calibre, and veraPDF run as external tools inside a per-job sandbox. Some formats use in-process TypeScript engines: HWP 5.0 (OLE2 CFBF), BZip2, TrueType/OpenType font tables, B-spline and Bézier path flattening, and Oklab and NeuQuant palette quantization.

## Repository layout

```
filefairy/
├── src/
│   ├── app/                 # Next.js pages and API routes
│   │   ├── [locale]/        # Localized UI (converter, /[slug], /api-docs)
│   │   └── api/             # convert, formats, queue, storage, keys, health, v1/*
│   ├── components/          # UI and API documentation components
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 schema and paths
│   │   ├── conversions/     # Conversion engines and dispatchers
│   │   ├── queue/           # Redis queue (bullmq-engine.ts, conversion-queue.ts)
│   │   ├── storage/         # Local, S3, and OCI storage backends
│   │   ├── registry.ts      # Canonical format definitions & options
│   │   └── slug-parser.ts   # [source]-to-[target] route parser
│   └── worker/              # Queue worker entry point
├── sdk/                     # TypeScript and Python clients
├── bench/                   # Quality and speed benchmarks
├── docs/                    # Policy decisions, deployment, configuration, generated stats
├── scripts/                 # Build, verification, and doc generation scripts
├── tests/                   # Vitest unit, integration, and drift tests
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

## Policy decisions

Output defaults, limits, engines, and the quality gate are recorded with their rationale in [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md).
