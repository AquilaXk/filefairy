---
title: API
description: Convert files with one HTTP request, run DAG pipelines, manage webhooks and presets, and use utility tools or website capture.
---

Read the full interactive reference at [`/api-docs`](https://convert.aquilaxk.site/api-docs), starting with [`/api-docs/quickstart`](https://convert.aquilaxk.site/api-docs/quickstart). Topic pages cover `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, and `errors`. Build and run named-task workflows visually at [`/job-builder`](https://convert.aquilaxk.site/job-builder).

Fetch the OpenAPI 3.1 schema at `GET /api/v1/openapi.json` (alias `GET /api/openapi.json`). Seven official language SDKs, the zero-dependency CLI (`filefairy-cli`), and the `filefairy-mcp` server are documented in [SDKs, CLI & MCP](/getting-started/sdks-and-mcp/).

## Convert a file synchronously

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

You can also pass the key in an `x-api-key` header. JSON responses return `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`, and an inline `dataUri` for small results.

Send `Accept: application/octet-stream` or `?raw=true` to stream converted bytes directly without buffering large outputs in heap memory:

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

Send `Prefer: respond-async` to hand a synchronous conversion request to the job queue and receive HTTP `202` with a job location. Usage is completely free with no daily credit cap or paid plans (`PRICING_ENABLED=false`, policy decision 660 in [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)). Anonymous callers have a 1 GB file limit (10 GB signed in), and burst, concurrency (25 jobs), timeout (60 min async / 90 s sync), and size safety limits remain active.

## Public v1 endpoints

These routes live under `/api/v1/*` and `/api/keys/*`.

- **Synchronous conversion**: `POST /api/v1/convert` (`multipart/form-data` with `file`, `targetFormat`, optional `options`, `Idempotency-Key`, streaming `?raw=true`, and `Prefer: respond-async`).
  - `layout` (PDF to TXT): set `true` to keep physical page layout so table rows stay on one line. The default extracts text in reading order.
  - `imageDpi` (72-1200) and `jpegQuality` (1-100) (Office to PDF): select a compression profile. By default embedded JPEG streams, outlines, and links pass through unchanged.
  - `engine: "chrome"` (`html`, `htm`, `xhtml` to `pdf`): opt into offline Chromium HTML-to-PDF rendering inside a zero-egress sandbox when you need modern CSS Grid or Flexbox layout.
  - `customFonts`: pass uploaded font `storageKey` references to stage per-job font bundles for LibreOffice conversions.
  - `pdfa` (`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) or `pdfStandard`: request veraPDF-validated PDF/A output (defaults to PDF/A-2b). Missing veraPDF returns `503`, and failed validation returns `422` with `failedRules` and `profile`.
  - **Structured OCR**: export `pdf -> json` (OCR JSON v1.0), `hOCR`, `ALTO`, or searchable PDF using PP-OCRv5 mobile ONNX models and Tesseract. Responses include `X-Ocr-Engine` and `X-Ocr-Confidence` headers.
- **Operations catalog**: `GET /api/v1/operations` lists all 40 DAG graph operations with availability, free billing metadata (`baseWeight: 0` when `PRICING_ENABLED=false`), and optional `operation`, `input_format`, `output_format`, `engine`, and `include=options_schema,engine_versions` filters. Enforces the fail-closed `X-FileFairy-Region` guard when `DEPLOYMENT_REGION` is configured.
- **Jobs and DAG pipelines**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/retry`, `POST /api/v1/jobs/:id/nodes/:nodeId/cancel`, and `POST /api/v1/jobs/:id/nodes/:nodeId/retry`. Supports single conversions, sequential `tasks`, and `graph` DAGs with `ignore_error`, `waiting_reason`, Redis pub/sub wait wakeup, concurrency and fairness controls, and HMAC-SHA256 webhooks. `optimize` supports PDF, PNG, JPEG, WebP, AVIF, GIF, and SVG, and `metadata.write` merges XMP packets losslessly.
- **Granular v2 scopes and usage**: API keys support `scopeVersion: 2` least-privilege scopes (`credentials`, `webhooks`, `presets`, `signed_urls`, `watched_sources` read/write alongside `convert:read`, `convert:write`, `storage:download`, and admin `*`). Check usage status at `GET /api/keys/usage` (`unlimited: true` when `PRICING_ENABLED=false`).
- **Presets and watched sources**: manage reusable option templates at `/api/v1/presets` (`POST`, `GET`, `GET/:id`, `PATCH/:id`, `DELETE/:id`) and automated polling sources at `/api/v1/watched-sources` (including `POST /api/v1/watched-sources/:id/poll`).
- **BYOS storage credentials and signed URLs**: manage Bring Your Own Storage credentials at `/api/v1/storage/credentials` (`POST`, `GET`, `DELETE/:id`). Manage pre-authorized conversion links at `/api/v1/signed-urls` (`GET`, `POST`, `GET/:id`, `DELETE/:id`, `GET` and `HEAD /:id/run`).
- **Sandbox hashes**: manage allowlisted sandbox test file hashes (up to 5 MiB, 60 requests/hour) at `/api/v1/sandbox/hashes` (`GET`, `POST`, `DELETE/:hash`).
- **Webhooks and DLQ**: manage subscriptions at `/api/v1/webhooks` (CRUD, `/:id/test`, `/:id/deliveries`, `secrets/rotate`, also available via `filefairy webhooks secrets rotate`). Inspect deliveries at `GET /api/webhooks/deliveries`, and replay failures via `/api/webhooks/dlq` (`GET`, `DELETE`, `/:id`, `/:id/replay`).
- **tus 1.0.0 uploads**: `OPTIONS` and `POST /api/v1/uploads`, plus `HEAD`, `PATCH`, and `DELETE /api/v1/uploads/:id`.
- **Direct multipart uploads**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, and `DELETE /api/v1/uploads/direct/:id`.
- **Archive inspection**: `POST /api/v1/archives/inspect` lists archive entries and encryption status without extracting payloads.
- **OCR languages**: `GET /api/v1/ocr/languages` lists installed language packs and script metadata.

## Web application endpoints

- `POST /api/convert` and `POST /api/convert/batch` (ZIP bundling): synchronous browser conversions.
- `GET /api/formats`: format registry with optional `category`, `source`, `target`, and `engine` query parameters. Returns `formats`, `engines`, `capture`, and conditional `pairs`.
- `/api/tools/*`: 31 utility routes (24 web UI tools plus 7 backend PDF endpoints). Covers PDF editing (merge, split, rotate, extract, delete, reorder, protect, unlock, watermark, sign, redact, metadata, page numbers, repair, linearize, flatten, signature verification, crop, and N-up), image edits (resize, crop, lossless EXIF strip, thumbnail, watermark), audio/video trimming and `media-package`, and archive creation (compression levels, ZIP/7z passwords, `tar.zst`/`tar.xz`) or selective extraction.
- `POST /api/capture/jobs`: capture public web pages as PDF, PNG, or JPG inside a relay-only network namespace with Landlock confinement.
- `POST /api/fetch-url`: remote URL ingestion with JSON body `{"url": "https://example.com/asset.png"}`.
- `POST /api/queue/jobs`: submit a queued web job. Poll with `GET /api/queue/jobs/:id` (`?stream=true` streams Server-Sent Events), cancel with `DELETE /api/queue/jobs/:id`, and read metrics on the loopback port with `GET /api/queue/stats`.
- `POST /api/storage/multipart`: chunked uploads with `action` set to `initiate`, `chunk`, `complete`, or `abort`. Download stored results at `GET /api/storage/file/[...key]`.
- `GET /api/health`: returns `{"status": "healthy" | "unhealthy"}` (plus `region` when `DEPLOYMENT_REGION` is set) with HTTP `200` or `503` from live `redis` and `storage` probes. Ten native binaries (`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`, `pandoc`) are advisory components. Detailed `components` requires an admin wildcard (`*`) API key and, in production, a loopback caller without external proxy forwarding headers (`403` otherwise). Liveness and conversion probes are also served at `GET /api/health/live` and `GET /api/health/conversion`.
