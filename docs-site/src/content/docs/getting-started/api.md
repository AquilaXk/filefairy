---
title: API
description: Convert a file with one HTTP request, queue jobs and pipelines, and upload large files. Endpoint overview with links to the live API reference.
---

The written reference is served at [`/api-docs`](https://convert.aquilaxk.site/api-docs) on the live service, starting at [`/api-docs/quickstart`](https://convert.aquilaxk.site/api-docs/quickstart). The topic pages are `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, and `errors`. You can also compose and run named-task workflows interactively at [`/job-builder`](https://convert.aquilaxk.site/job-builder).

The OpenAPI 3.1 document is at `GET /api/v1/openapi.json` (alias `GET /api/openapi.json`). TypeScript, Python, and zero-dependency CLI (`sdk/cli`, `filefairy-cli`) clients are in [sdk/](https://github.com/AquilaXk/filefairy/tree/main/sdk).

## Convert a file synchronously

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $EASYCONVERT_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

The key can also be sent in an `x-api-key` header. The response is JSON with `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`, and a `dataUri` for small results. Send `Accept: application/octet-stream` (or `?raw=true`) to receive the converted bytes directly:

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $EASYCONVERT_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

Callers without an account have a daily limit (policy decision 16 in [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)).

## Public v1 endpoints

These endpoints live under `/api/v1/*`.

- **Synchronous conversion**: `POST /api/v1/convert` (`multipart/form-data` with `file`, `targetFormat`, optional `options`, and an optional `Idempotency-Key` header).
  - `layout` (PDF to TXT): `true` keeps the physical page layout so table rows stay on one line. The default reads text in reading order, column after column.
  - `imageDpi` (72-1200) and `jpegQuality` (1-100) (Office to PDF): opt into a compression profile. By default the embedded JPEG streams, the outline, and the links pass through unchanged.
  - `pdfa` (`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) or `pdfStandard`: request PDF/A output. A request that names no level (`{}` or `"pdfa"`) is answered at PDF/A-2b. A missing veraPDF answers `503`. A file that fails validation answers `422` with the failed rule IDs (`failedRules`) and the requested `profile`.
- **Jobs and pipelines**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`. Single-step conversions, sequential `tasks` pipelines, and multi-node `graph` DAGs, with two-phase quota reservation, server-side wait polling, and optional HMAC-SHA256 webhook callbacks.
- **tus 1.0.0 uploads**: `OPTIONS` and `POST /api/v1/uploads`, `HEAD`, `PATCH`, and `DELETE /api/v1/uploads/:id`.
- **Direct multipart uploads**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, `DELETE /api/v1/uploads/direct/:id`.
- **Archive inspection**: `POST /api/v1/archives/inspect` lists entries and encryption status without extracting payloads.
- **OCR languages**: `GET /api/v1/ocr/languages` lists installed language packs and script metadata.

## Web application endpoints

- `POST /api/convert` and `POST /api/convert/batch` (ZIP bundling): synchronous conversion.
- `GET /api/formats`: format registry, with optional `category` and `search` query parameters.
- `POST /api/fetch-url`: remote ingestion, body `{"url": "https://example.com/asset.png"}`.
- `POST /api/queue/jobs` with `{"filename": "model.step", "targetFormat": "stl", "storageKey": "...", "fileSize": 1048576, "options": {}}`: submit a job. `GET /api/queue/jobs/:id` polls it (`?stream=true` streams Server-Sent Events), `DELETE /api/queue/jobs/:id` cancels it, and `GET /api/queue/stats` reports queue metrics (the loopback port of the web service only; the proxy does not forward it).
- `POST /api/storage/multipart` with `action` set to:
  - `initiate`: JSON body `{"filename": "archive.zip", "mimeType": "application/zip", "totalSize": 104857600}` (optional `partSize`, or `contentType` and `fileSize` on job handoff). Returns `uploadId`, `key`, `partSize`, `totalParts`, and `expiresAt`.
  - `chunk`: `?action=chunk&uploadId=...&partNumber=1` with a raw `application/octet-stream` body and `Content-Length`.
  - `complete`: `{"uploadId": "...", "parts": [{"partNumber": 1, "etag": "..."}]}`.
  - `abort`: `{"uploadId": "..."}`.
  - `GET /api/storage/file/[...key]` downloads the stored file.
- `GET /api/health`: `{"status": "healthy" | "unhealthy"}` with HTTP `200` or `503`, from live `redis` (when configured) and `storage` probes. The native binaries (`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`) are advisory components. A request with a wildcard (`*`) scope API key also gets `components`.
