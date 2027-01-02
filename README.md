<p align="center">
  <img src="public/filefairy-logo.webp" width="80" alt="FileFairy">
</p>

<h1 align="center">FileFairy</h1>

<p align="center">
  Self-hostable open-source file conversion server with a web app, HTTP API, SDKs, and MCP.
  <br>
  <a href="https://convert.aquilaxk.site"><b>Try it at convert.aquilaxk.site ↗</b></a> ·
  <a href="#quick-start"><b>Self-host with Docker</b></a>
</p>

<p align="center">
  <a href="https://github.com/AquilaXk/filefairy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AquilaXk/filefairy/actions/workflows/ci.yml/badge.svg?branch=main&style=flat-square"></a>
  <a href="https://github.com/AquilaXk/filefairy/releases"><img alt="Release" src="https://img.shields.io/github/v/release/AquilaXk/filefairy?include_prereleases&style=flat-square"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
  <a href="https://github.com/sponsors/AquilaXk"><img alt="GitHub Sponsors" src="https://img.shields.io/github/sponsors/AquilaXk?style=flat-square&logo=githubsponsors&label=Sponsors"></a>
</p>

<p align="center">
  <a href="https://aquilaxk.github.io/filefairy/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs-site/public/media/workspace-done-dark.webp">
      <img src="docs-site/public/media/workspace-done-light.webp" width="720" alt="FileFairy web app with five finished conversions, each with Show preview and Download buttons">
    </picture>
  </a>
  <br>
  <a href="https://aquilaxk.github.io/filefairy/"><b>Watch the demo ↗</b></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Self-host with Docker</b></a> ·
  <a href="https://convert.aquilaxk.site"><b>Live service</b></a> ·
  <a href="https://convert.aquilaxk.site/api-docs"><b>API reference</b></a> ·
  <a href="https://aquilaxk.github.io/filefairy/"><b>Project page</b></a> ·
  <a href="#documentation"><b>Docs</b></a> ·
  English | <a href="README.ko.md">한국어</a>
</p>

FileFairy converts files across **333 file formats** and **3,152 conversion pairs** in **13 categories**. Use the hosted service at <https://convert.aquilaxk.site> completely free with no daily credit cap or paid plans, or deploy it on your own infrastructure with Docker Compose.

## Highlights

- **333 Formats Across 13 Categories** (`3,152` source-to-target pairs), one API. Covers images (including camera RAW), documents, archives, video, audio, subtitles, ebooks, spreadsheets, presentations, data, vector graphics, fonts, and CAD and 3D. See the [format matrix](#supported-format-matrix-13-categories).
- **Completely free with no paid plans.** Daily credit caps and paid tiers are suspended by default (`PRICING_ENABLED=false`, policy decision 660 in [docs/policy-decisions.md](docs/policy-decisions.md)). Anonymous uploads support up to 1 GB per file; signed-in accounts get up to 10 GB per file, 25 concurrent jobs, and 60-minute queued timeouts while DoS and safety limits stay active.
- **Sandboxed engines.** CLI tools (LibreOffice, FFmpeg, Poppler, Tesseract, 7-Zip, Calibre, veraPDF, Pandoc, qpdf, dcraw_emu) run inside per-job Linux namespace and Landlock ABI v4+/v6 child sandboxes. Opt-in offline Chromium (`engine: "chrome"`) renders HTML to PDF with zero network egress. `sharp`/libvips runs in-process or in `sharp-sandbox-helper` on Linux production containers, and `cpu-pool` isolates pure-TypeScript binary codecs (HWP 5.0, BZip2, font tables, vector paths, palette quantization).
- **Multilingual and structured OCR.** PP-OCRv5 mobile ONNX models recognize 36 languages plus `auto` script detection. Produce searchable PDFs, structured `hOCR`, `ALTO`, and `JSON` outputs, or run browser Edge OCR.
- **PDF/A output.** veraPDF validates every PDF/A result against the requested conformance level.
- **Synchronous and queued conversion.** `POST /api/v1/convert` answers inline or queues work with `Prefer: respond-async`. `POST /api/v1/jobs` runs single jobs, `tasks` pipelines, and `graph` DAGs on Redis with node controls and HMAC-SHA256 webhooks.
- **Utility tools, optimizers, and website capture.** 31 `/api/tools/*` routes edit PDFs (including page numbers, repair, linearize, flatten, signature verification, crop, and N-up), images, audio, video, and archives (with compression levels, ZIP/7z passwords, `tar.zst`/`tar.xz`, and selective extraction). Built-in optimizers compress PDF, PNG, JPEG, WebP, AVIF, GIF, and SVG, metadata writes merge XMP losslessly, and `/api/capture/jobs` renders web pages to PDF, PNG, or JPG.
- **Large uploads.** Supports tus 1.0.0 resumable uploads and presigned direct multipart uploads on S3, OCI, or local storage.
- **Fail-closed validation.** The server rejects zero-byte files, spoofed magic bytes, corrupt headers, and unsupported pairs with HTTP 400 or 422. No silent fallback exists.
- **Scheduled deletion.** Results expire 10 minutes after their first complete download or 1 hour after conversion. Uploads expire 10 minutes after the last job reading them finishes (policy decision 125 in the [docs/policy-decisions.md](docs/policy-decisions.md) index).
- **Localized web app, modern auth, and status page.** Ships 5 UI locales (`en`, `ko`, `es`, `de`, `fr`), Google and GitHub OAuth, WebAuthn passkeys, TOTP 2FA, pair pages (`/pdf-to-docx`, `/png-to-webp`, `/mp4-to-mp3`), interactive [`/job-builder`](https://convert.aquilaxk.site/job-builder), public [`/status`](https://convert.aquilaxk.site/status), and OpenAPI 3.1 docs.

## Supported Format Matrix (13 Categories)

FileFairy reads and writes the formats below. `GET /api/formats` lists them with the pairs and engines each deployment supports.

<!-- registry-stats:start -->
| Category | Format Count | Supported Extensions |
| :--- | ---: | :--- |
| **Images** (`image`) | 60 | 3FR, AI, ARW, AVIF, BMP, CR2, CR3, CRW, CUR, DCR, DDS, DNG, EPS, ERF, EXR, GIF, HEIC, HEIF, HIF, ICB, ICNS, ICO, IIQ, J2K, JFIF, JIF, JP2, JPE, JPEG, JPF, JPG, JXL, KDC, MOS, MRW, NEF, ORF, PBM, PCD, PCX, PEF, PGM, PNG, PNM, PPM, PSB, PSD, RAF, RAW, RW2, TGA, TIF, TIFF, VDA, VST, WBMP, WEBP, X3F, XCF |
| **Documents** (`document`) | 44 | ABW, DJVU, DOC, DOCM, DOCX, DOT, DOTX, EML, FODT, HOCR, HTM, HTML, HWP, HWPX, LATEX, LOG, LWP, MAN, MARKDOWN, MD, MSG, ODD, ODG, ODT, OTT, OXPS, PAGES, PDB, PDF, PDFA, PUB, RST, RTF, SDW, SXW, TEX, TEXT, TXT, WPD, WPS, XHTML, XML, XPS, ZABW |
| **Archives** (`archive`) | 48 | 7Z, ACE, ALZ, ARC, ARJ, BZ, BZ2, CAB, CPIO, DEB, DMG, EAR, GZ, IMG, ISO, JAR, LHA, LZ, LZH, LZMA, LZO, RAR, RPM, RZ, TAR, TAR.7Z, TAR.BZ, TAR.BZ2, TAR.GZ, TAR.LZO, TAR.XZ, TAR.Z, TAR.ZST, TAZ, TBZ, TBZ2, TGZ, TLZ, TXZ, TZ, TZO, TZST, WAR, XZ, Z, ZIP, ZST, ZSTD |
| **Video** (`video`) | 39 | 3G2, 3GP, 3GPP, ASF, AV1, AVI, CAVS, DIVX, DV, DVR, F4V, FLV, H264, H265, HEVC, M2TS, M2V, M4V, MKV, MOD, MOV, MP4, MPE, MPEG, MPG, MTS, MXF, OGV, QT, RM, RMVB, SWF, TS, VOB, WEBM, WEBP, WMV, WTV, XVID |
| **Audio** (`audio`) | 30 | AAC, AC3, AIF, AIFC, AIFF, ALAC, AMR, APE, AU, CAF, DSS, DTS, FLAC, M4A, M4B, MID, MIDI, MKA, MP3, MPC, OGA, OGG, OPUS, RA, SPX, VOC, WAV, WAVE, WEBA, WMA |
| **Subtitles** (`subtitle`) | 5 | ASS, SRT, SSA, SUB, VTT |
| **Ebooks** (`ebook`) | 24 | AZW, AZW3, AZW4, CB7, CBC, CBR, CBT, CBZ, CHM, DJV, EPUB, FB2, HTMLZ, IBOOKS, LIT, LRF, MOBI, OEB, PML, PRC, RB, SNB, TCR, TXTZ |
| **Spreadsheets** (`spreadsheet`) | 21 | 123, DBF, DIF, ET, FODS, NUMBERS, ODS, OTS, PRN, QPW, SDC, SLK, WK1, WK3, WK4, WKS, XLS, XLSM, XLSX, XLT, XLTX |
| **Presentations** (`presentation`) | 18 | DPS, FODP, KEY, KEYNOTES, ODP, OTP, POT, POTX, PPS, PPSX, PPT, PPTM, PPTX, PRESENTATION, SDA, SHW, SXD, SXI |
| **Data & Tables** (`data`) | 11 | CSV, JSON, JSONL, NDJSON, PARQUET, TAB, TOML, TSV, XML, YAML, YML |
| **Vector** (`vector`) | 10 | CDR, CGM, EMF, PS, SK, SK1, SVG, SVGZ, VSD, WMF |
| **Fonts** (`font`) | 10 | BIN, DFONT, EOT, OTF, PFA, PFB, SVG, TTF, WOFF, WOFF2 |
| **CAD & 3D** (`cad`) | 13 | DGN, DWF, DWFX, DWG, DWS, DWT, DXF, IGES, IGS, OBJ, STEP, STL, STP |
<!-- registry-stats:end -->

Regenerate `docs/generated/registry-stats.json` and the table above after changing `src/lib/registry.ts`:

```bash
npm run docs:generate
```

## Quick start

Requirements: Node.js 24 or newer, npm 10 or newer, and Docker with Compose for the worker.

```bash
git clone https://github.com/AquilaXk/filefairy.git
cd filefairy
npm install
docker compose up -d   # Redis and one worker, local storage, no cloud setting or secret needed
npm run dev            # web app at http://localhost:3000
```

`docker compose up` starts Redis and one worker subscribed to every queue. Run `docker compose --profile split up -d --scale worker=0` to isolate each resource class on its own worker. For a production build, run `npm run build` and `npm start`.

### Split workers and sizing (`--profile split`)

| Service | Queue / Profile | Concurrency | CPU / RAM | Workloads |
| :--- | :--- | :--- | :--- | :--- |
| `worker` | All queues (default) | `3` local / `4` prod | `2.5` CPU / `10 GB` (local), `2.1` CPU / `14 GB` (prod) | All resource classes in one container |
| `worker-light` | `WORKER_QUEUES=light` (`--profile split`) | `6` | `2.0` CPU / `4 GB` | Text/markup, data, subtitles, fonts, small web images, SVG (`<= 10 MB`) |
| `worker-cpu` | `WORKER_QUEUES=cpu` (`--profile split`) | `3` | `2.5` CPU / `10 GB` (local), `12 GB` (prod) | Video, audio, Office/PDF/HWP, ebooks, archives, heavy images, raster-to-SVG, or `> 10 MB` |
| `worker-memory` | `WORKER_QUEUES=memory` (`--profile split`) | `1` (`WORKER_MAX_RSS_MB=12288`) | `2.0` CPU / `14 GB` | OCR, high-DPI rendering/redaction, CAD/3D, camera RAW, or `> 50 MB` |
| `worker-gpu` | `WORKER_QUEUES=gpu` (`--profile gpu` or `--profile split`, `/dev/dri`) | `3` | `4.0` CPU / `12 GB` | Explicit `hwaccel` VA-API jobs (software video routes to `cpu`) |

### Air-gapped and internal network mode

Run FileFairy without internet egress by setting `HTML_IMAGE_FETCH=off`, `CAPTURE_WEBSITE_ENABLED=false`, and `STRICT_SANDBOX=true`. Workers run with a read-only root filesystem, `cap_drop: ALL`, and `docker/seccomp-worker.json`. For Kubernetes deployments, apply a `NetworkPolicy` that allows egress only to Redis and storage. See [docker/AIRGAP.md](docker/AIRGAP.md) for the hardening guide and manifest.

The production stack (web, worker, Redis, hard limits) uses `docker-compose.prod.yml`. Read the [Self-hosting guide](https://aquilaxk.github.io/filefairy/getting-started/self-hosting/) and [docs/deploy-oci.md](docs/deploy-oci.md) for production deployment details.

## Clients and Packages

### Official SDKs and CLI

Eight clients live in [sdk/](sdk): 7 language SDKs (**TypeScript**, **Python**, **Go**, **PHP**, **Java**, **Ruby**, and **.NET**) plus the zero-dependency CLI (**`filefairy-cli`** in `sdk/cli`). See [sdk/README.md](sdk/README.md) for install commands and runtime versions.

| Client | Directory | Package |
| :--- | :--- | :--- |
| TypeScript / JavaScript | `sdk/typescript` | `filefairy-sdk` (npm) |
| Python | `sdk/python` | `filefairy-sdk` (PyPI) |
| Go | `sdk/go` | `github.com/AquilaXk/filefairy/sdk/go` |
| PHP | `sdk/php` | `filefairy/sdk` (Packagist) |
| Java | `sdk/java` | `io.filefairy:filefairy-sdk` (Maven) |
| Ruby | `sdk/ruby` | `filefairy-sdk` (RubyGems) |
| .NET (C#) | `sdk/dotnet` | `FileFairy.Sdk` (NuGet) |
| CLI | `sdk/cli` | `filefairy-cli` (npm) |

### Standalone Workspace Packages

Four standalone npm packages live in `packages/` (all Apache-2.0, Node.js 20+):

- **`filefairy-mcp`** (`packages/filefairy-mcp`): zero-dependency MCP server supporting stdio JSON-RPC and Streamable HTTP (`POST`/`DELETE` `/mcp`).
- **`filefairy-archive`** (`packages/filefairy-archive`): fail-closed readers for ACE, ALZ, ARC, Classic HFS, RZIP, and stored RAR 4.x archives.
- **`filefairy-format-signatures`** (`packages/filefairy-format-signatures`): zero-dependency magic-byte MIME sniffer, OLE2 inspector, and extension-spoof detector.
- **`filefairy-subtitles`** (`packages/filefairy-subtitles`): zero-dependency subtitle parser and metadata inspector for SRT, WebVTT, ASS, SSA, and MicroDVD.

## API

Read the API guide at `/api-docs`, starting with [`/api-docs/quickstart`](https://convert.aquilaxk.site/api-docs/quickstart). Topic pages cover `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, and `errors`. Build and run named-task workflows interactively at [`/job-builder`](https://convert.aquilaxk.site/job-builder). Fetch the OpenAPI 3.1 document at `GET /api/v1/openapi.json` (alias `GET /api/openapi.json`).

Convert a file synchronously:

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

You can also pass the key in an `x-api-key` header. API keys support granular v2 scopes, IP/CIDR allowlists, and expiration dates. The response returns JSON with `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`, and a `dataUri` for small results. Send `Accept: application/octet-stream` (or `?raw=true`) to stream the converted bytes directly:

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

Usage is completely free with no daily credit cap or paid plans (`PRICING_ENABLED=false`, policy decision 660 in [docs/policy-decisions.md](docs/policy-decisions.md)). Anonymous callers have a 1 GB file limit (10 GB when signed in), and standard burst, concurrency (25 jobs), timeout (60 min async / 90 s sync), and size safety limits remain active.

<details>
<summary>Public v1 endpoints (<code>/api/v1/*</code>)</summary>

- **Synchronous conversion**: `POST /api/v1/convert` (`multipart/form-data` with `file`, `targetFormat`, optional `options`, and optional `Idempotency-Key`). Supports streaming raw sync responses, `Prefer: respond-async` (`202`), `pdf` to `json` structured OCR JSON, `customFonts` bundles, and engine selection (including opt-in offline Chromium `engine: "chrome"` for HTML to PDF).
  - `layout` (PDF to TXT): `true` keeps the physical page layout so table rows stay on one line. The default reads text in reading order, column by column.
  - `imageDpi` (72-1200) and `jpegQuality` (1-100) (Office to PDF): opt into a compression profile. By default, embedded JPEG streams, outlines, and links pass through unchanged.
  - `pdfa` (`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) or `pdfStandard`: request PDF/A output. A request without a level (`{}` or `"pdfa"`) defaults to PDF/A-2b. Missing veraPDF returns `503`. Validation failure returns `422` with `failedRules` and the requested `profile`.
- **Jobs and DAG pipelines**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/retry`, `POST /api/v1/jobs/:id/nodes/:nodeId/cancel`, and `POST /api/v1/jobs/:id/nodes/:nodeId/retry`. Supports single conversions, sequential `tasks` pipelines, and multi-node `graph` DAGs with `ignore_error`, `waiting_reason`, pub/sub wait wakeup, concurrency and fairness limits, and HMAC-SHA256 webhooks. `optimize` supports PDF, PNG, JPEG, WebP, AVIF, GIF, and SVG, and `metadata.write` merges XMP packets losslessly.
- **Operations catalog**: `GET /api/v1/operations` lists all 40 DAG operations, installed engines, free billing metadata (`baseWeight: 0` when `PRICING_ENABLED=false`), and region guard metadata.
- **Presets**: `POST /api/v1/presets`, `GET /api/v1/presets`, `GET /api/v1/presets/:id`, `PATCH /api/v1/presets/:id`, and `DELETE /api/v1/presets/:id` manage reusable conversion options and workflow templates.
- **Watched sources**: `POST /api/v1/watched-sources`, `GET /api/v1/watched-sources`, `GET /api/v1/watched-sources/:id`, `PATCH /api/v1/watched-sources/:id`, `DELETE /api/v1/watched-sources/:id`, and `POST /api/v1/watched-sources/:id/poll` automate remote storage polling.
- **BYOS storage credentials**: `POST /api/v1/storage/credentials`, `GET /api/v1/storage/credentials`, and `DELETE /api/v1/storage/credentials/:id` store encrypted customer storage credentials.
- **Signed URLs**: `POST /api/v1/signed-urls`, `GET /api/v1/signed-urls`, `GET /api/v1/signed-urls/:id`, `DELETE /api/v1/signed-urls/:id`, and `GET`/`HEAD /api/v1/signed-urls/:id/run` manage on-demand HMAC-signed conversion links.
- **Sandbox hashes**: `POST /api/v1/sandbox/hashes`, `GET /api/v1/sandbox/hashes`, and `DELETE /api/v1/sandbox/hashes/:hash` register allowlisted test files (up to 5 MiB, 60 requests/hour) for sandbox API keys.
- **Webhooks and DLQ**: `POST /api/v1/webhooks`, `GET /api/v1/webhooks`, `GET /api/v1/webhooks/:id`, `PATCH /api/v1/webhooks/:id`, `DELETE /api/v1/webhooks/:id`, `POST /api/v1/webhooks/:id/test`, `GET /api/v1/webhooks/:id/deliveries`, and `POST /api/v1/webhooks/secrets/rotate` (also via `filefairy webhooks secrets rotate`). Delivery logs live at `GET /api/webhooks/deliveries`, and dead-letter queue operations live at `/api/webhooks/dlq` (`GET`, `DELETE`, and `POST /api/webhooks/dlq/:id/replay`).
- **Usage**: `GET /api/keys/usage` reports key usage status (`unlimited: true` when `PRICING_ENABLED=false`).
- **tus 1.0.0 uploads**: `OPTIONS` and `POST /api/v1/uploads`, plus `HEAD`, `PATCH`, and `DELETE /api/v1/uploads/:id`.
- **Direct multipart uploads**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, and `DELETE /api/v1/uploads/direct/:id`.
- **Archive inspection**: `POST /api/v1/archives/inspect` lists entries and encryption status without extracting payloads.
- **OCR languages**: `GET /api/v1/ocr/languages` lists installed language packs and script metadata.

</details>

<details>
<summary>Web application endpoints</summary>

- `POST /api/convert` and `POST /api/convert/batch` (ZIP bundling): synchronous conversion.
- `GET /api/formats`: format registry with optional `category`, `source`, `target`, and `engine` query parameters.
- `POST /api/tools/*`: 31 utility routes covering PDF editing (merge, split, rotate, delete, extract, reorder, protect, unlock, watermark, sign, redact, metadata, plus backend endpoints for page numbers, repair, linearize, flatten, signature verification, crop, and N-up), images (resize, crop, lossless EXIF strip, thumbnail, watermark), audio and video (lossless-capable trim, extract, watermark, media package), and archives (create with compression levels, ZIP/7z passwords, and `tar.zst`/`tar.xz`; selective extraction).
- `POST /api/capture/jobs`: website capture to PDF, PNG, or JPG.
- `POST /api/fetch-url`: remote ingestion with body `{"url": "https://example.com/asset.png"}`.
- `POST /api/queue/jobs` with `{"filename": "model.step", "targetFormat": "stl", "storageKey": "...", "fileSize": 1048576, "options": {}}`: submit a job. `GET /api/queue/jobs/:id` polls status (`?stream=true` streams Server-Sent Events), `DELETE /api/queue/jobs/:id` cancels it, and `GET /api/queue/stats` reports queue metrics (loopback port only; the proxy does not forward it).
- `POST /api/storage/multipart` with `action` set to:
  - `initiate`: JSON body `{"filename": "archive.zip", "mimeType": "application/zip", "totalSize": 104857600}` (optional `partSize`, or `contentType` and `fileSize` on job handoff). Returns `uploadId`, `key`, `partSize`, `totalParts`, and `expiresAt`.
  - `chunk`: `?action=chunk&uploadId=...&partNumber=1` with a raw `application/octet-stream` body and `Content-Length`.
  - `complete`: `{"uploadId": "...", "parts": [{"partNumber": 1, "etag": "..."}]}`.
  - `abort`: `{"uploadId": "..."}`.
  - `GET /api/storage/file/[...key]` downloads the stored file.
- `GET /api/health`: returns `{"status": "healthy" | "unhealthy"}` (plus optional `region` when `DEPLOYMENT_REGION` is set) with HTTP `200` or `503` from live `redis` and `storage` probes. Advisory binaries check 10 tools (`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`, `pandoc`). A wildcard (`*`) scope API key also returns `components`, restricted to loopback callers in production. Use `GET /api/health/live` for process liveness and `GET /api/health/conversion` for loopback-only smoke conversions.

</details>

## Configuration

The server and worker validate the full environment at startup and refuse to run on any malformed value. [docs/configuration.md](docs/configuration.md) lists all variables, and [docs/configuration.example.env](docs/configuration.example.env) provides a starting file.

<details>
<summary>Settings that matter most in production</summary>

- `KEY_HASH_PEPPER`: server-side secret that stores API key hashes as HMAC-SHA256 instead of plain SHA-256. Use a random value of at least 32 bytes. To rotate without downtime, set the new value and put the old one in `KEY_HASH_PEPPER_PREVIOUS`. The server verifies a key matching only the old value and rehashes it on first use. Rotating without `KEY_HASH_PEPPER_PREVIOUS` invalidates existing keys.
- `JOB_SECRET_KEK`: secret that seals signed URLs and request headers in queued job data (AES-256-GCM, bound to the job id). Production requires it on the web app and every worker. Use a value such as `openssl rand -hex 32`, and do not reuse JWT, vault, or encryption secrets. `docker-compose.prod.yml` refuses to start workers until you set it. Outside production, an unset value uses a development key.
- `JOB_SECRET_KEK_PREVIOUS`: optional. During rotation, set it to the old `JOB_SECRET_KEK` so workers can still open earlier jobs, then remove it when those jobs finish. A job sealed under an unknown key fails closed.
- `EASYCONVERT_MAX_INPUT_PIXELS`: maximum pixels a still image (or an image inside a document) may declare. The server rejects larger images with HTTP 413 from the container header before decoding pixels. The default is 100000000 (100 megapixels) as a plain decimal integer, and values above 268402689 (16383 x 16383) clamp to 268402689. Startup schema validation fails closed and refuses to run on malformed values. Tighter built-in budgets apply to in-process per-pixel paths (Oklab and Riemersma palette quantization, camera RAW sensors, Ultra HDR).
- `TRUSTED_PROXIES`: client-IP trust mode. Production edge middleware requires either `TRUSTED_PROXIES` or `TRUSTED_CDN`; without either, the edge answers API routes with 503. Set `TRUSTED_PROXIES` to the CIDR list of proxy hops in front of the server, or `none` when exposed directly (every client then shares one rate-limit bucket).
- `TRUSTED_CDN`: set to `cloudflare` to honor `CF-Connecting-IP` from verified Cloudflare edge hops. Satisfies production edge middleware on its own when configured.
- `TRUSTED_PROXY_HEADER`: the single forwarding header your proxy maintains, `x-forwarded-for` (default) or `forwarded`.
- `PRICING_ENABLED`: boolean (default `false`). When `false`, paid plans are suspended, `/pricing` returns `404`, billing routes return `503`, and conversions run without daily credit caps while retaining DoS and safety bounds.
- `REDIS_STATE_URL` and `REDIS_QUEUE_URL`: optional split Redis connections that separate account, API key, and control-plane state from job queues (both fall back to `REDIS_URL`).
- `LOG_LEVEL`: controls structured JSON log verbosity (`debug`, `info`, `warn`, `error`, `silent`).

See also [docs/client-ip-trust.md](docs/client-ip-trust.md).

</details>

## Architecture

The web app (Next.js 15 App Router, TypeScript) accepts requests, enforces burst and safety limits, and emits structured JSON logs (`LOG_LEVEL`). Redis stores state and queues via Lua scripts, with optional split `REDIS_STATE_URL` and `REDIS_QUEUE_URL` connections. Workers isolate CLI tools in Linux namespace and Landlock ABI v4+/v6 child sandboxes. `sharp`/libvips runs in-process or in `sharp-sandbox-helper` on Linux production containers, while `cpu-pool` isolates pure-TypeScript binary codecs. Objects live on local disk, S3, or OCI object storage.

<details>
<summary>Repository layout</summary>

```
filefairy/
├── src/
│   ├── app/                 # Next.js pages and API routes
│   │   ├── [locale]/        # 5-locale UI (en, ko, es, de, fr): converter, /[slug], /api-docs, /job-builder, /status, /dashboard
│   │   └── api/             # convert, formats, tools, capture, queue, storage, keys, webhooks, health, v1/*
│   ├── components/          # UI and API documentation components
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 schema and paths
│   │   ├── conversions/     # Conversion engines, sharp-sandbox-helper, cpu-pool, dispatchers
│   │   ├── queue/           # Redis Lua queue, DAG scheduler, worker presence
│   │   ├── storage/         # Local, S3, and OCI storage backends
│   │   ├── registry.ts      # 333 canonical format definitions & options
│   │   └── slug-parser.ts   # [source]-to-[target] route parser
│   └── worker/              # Queue worker entry point
├── sdk/                     # 7 language SDKs (TS, Python, Go, PHP, Java, Ruby, .NET) and CLI (filefairy-cli)
├── packages/                # Standalone npm packages (filefairy-mcp, filefairy-archive, filefairy-format-signatures, filefairy-subtitles)
├── native/                  # Native helpers (pid-init, qpdf-runner, cad-convert, capture-website)
├── docs-site/               # Astro + Starlight project showcase site
├── deploy/                  # OCI deployment configs, Nginx, systemd, deploy scripts
├── e2e/                     # Playwright end-to-end and accessibility tests
├── bench/                   # Quality and speed benchmarks
├── docs/                    # Policy decisions index & shards, deployment, configuration, generated stats
├── scripts/                 # Build, verification, and doc generation scripts
├── tests/                   # Vitest unit, integration, and drift tests
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

</details>

## Development

```bash
npm test                   # Vitest (single-file: npm test -- tests/<file>.test.ts)
npm run check              # 9 parallel static gates (typecheck, lint, ci:local-check, 6 guards)
npm run ci:local-check     # CI workflow/action static checks and isolated setup check (changed paths only)
npm run guard:code-smells  # strict ESLint smell ratchet in src
npm run bench:quality      # conversion quality benchmark
```

- **Parallel check gates.** `npm run check` runs 9 gates concurrently: `typecheck`, `lint`, `ci:local-check`, `guard:anti-cheat`, `guard:code-smells`, `guard:policy-decisions`, `guard:lockfile`, `guard:test-durations`, and `guard:api-surface`.
- **CI local gate.** `npm run ci:local-check` validates workflow and action YAML files. It also runs `.github/actions/ci-setup/install-tools.sh` in a container (or a bash 4+ host fallback) to verify task limits, download bounds, retries, and digests. `--changed` runs only when `.github/`, `scripts/ci-*`, or `scripts/install-*` changed. `--all` forces a full run, and `--live` probes pinned download URLs.
- **Code smell ratchet.** `npm run guard:code-smells` runs ESLint over `src/**/*.{ts,tsx}` with 6 strict rules: `complexity` 30, `max-depth` 5, `max-params` 6, `no-nested-ternary`, `no-console`, and `no-explicit-any` (no file or function line-count limits). The check ignores inline `eslint-disable` comments. The baseline in `.github/code-smell-baseline.json` is zero (`[]`), so any new violation fails the gate.
- **Policy decisions.** Output defaults, limits, engines, and the quality gate live under `docs/policy-decisions/*.md`, indexed by [docs/policy-decisions.md](docs/policy-decisions.md). Update the matching shard and index in any commit that changes a policy.
- **Operations.** See [docs/operations/README.md](docs/operations/README.md), [docs/deploy-oci.md](docs/deploy-oci.md), and [docs/slo.md](docs/slo.md).
- **Static analysis.** SonarCloud, configured in `sonar-project.properties`.

One maintainer works on this project. Changes go straight to `main` and CI runs on every push. Remaining work is tracked in a local, untracked `TODO.md`. A release is tagged per deploy with a short hand-written note (see [docs/deploy-oci.md](docs/deploy-oci.md), "Releases", and [CHANGELOG.md](CHANGELOG.md)).

## Documentation

- [Project page](https://aquilaxk.github.io/filefairy/) (built from [docs-site/](docs-site))
- [Self-hosting guide](https://aquilaxk.github.io/filefairy/getting-started/self-hosting/)
- [Air-gap hardening](docker/AIRGAP.md)
- [SDKs and CLI](sdk/README.md)
- [Configuration](docs/configuration.md)
- [Deploy on OCI](docs/deploy-oci.md)
- [Policy decisions](docs/policy-decisions.md)
- [Client IP trust](docs/client-ip-trust.md)
- [Operations](docs/operations/README.md)
- [SLO](docs/slo.md)
- [Licensing](docs/licensing.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## Feedback

Found a bug or missing a format? [Open an issue](https://github.com/AquilaXk/filefairy/issues/new/choose). Share questions, ideas, and projects in [Discussions](https://github.com/AquilaXk/filefairy/discussions). If FileFairy saves you time, a star helps others find it.

## Sponsor

FileFairy is free and open source. Sponsorship funds development time and the servers that run conversions: [github.com/sponsors/AquilaXk](https://github.com/sponsors/AquilaXk).

### Supporters

Your name here. [Become a sponsor](https://github.com/sponsors/AquilaXk).

## Security

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## License

FileFairy is distributed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for parts that keep their own licenses. Versions published before 2026-11-12 used the MIT License.

- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): attribution, copyright, and license terms for all production dependencies.
- [docs/licensing.md](docs/licensing.md): external CLI tools (FFmpeg, Poppler, veraPDF), LGPL relinking, unRAR restrictions, and codec patent considerations.
