# Production Full-Test Harness

Run live black-box verification against `https://convert.aquilaxk.site` from one CLI entry point (`bench/production/full-run.ts`).

## 1. Prefetch and Audit Samples

All deep scenario files and remote corpus samples live outside git in `~/.cache/easyconvert-realworld/`.

```bash
# Audit local corpus and deep-sample coverage without downloading
npx tsx bench/production/fetch-samples.ts --audit

# Download 13 pinned internet samples (SHA-256 verified) and generate 9 local fixtures
npx tsx bench/production/fetch-samples.ts --deep-only

# Prefetch all 22 deep samples plus all 333 canonical format samples
npx tsx bench/production/fetch-samples.ts --all
```

Pass `--fetch-samples` to `full-run.ts` to run `--deep-only` (for `smoke` and `standard`) or `--all` (for `full`) before the suites start.

## 2. API Key Resolution

The runner reads the API key in this priority order:

1. Explicit `--api-key-env <VAR>` (checked in `process.env`, then repo `.env`).
2. Default environment priority: `EASYCONVERT_PROD_PROBE_API_KEY`, then `EASYCONVERT_PROBE_API_KEY`, then `EASYCONVERT_QA_API_KEY`.
3. Repo `.env` fallback (parsed as plain text without shell execution) in the same priority order.

If no key exists, the runner stops immediately and prints only the variable names it checked. It never logs or writes the key value to reports or child command arguments.

## 3. Profiles and Dry Run

Verify configuration, API key source, sample audit status, and credit budget without network traffic:

```bash
npx tsx bench/production/full-run.ts --dry-run --profile full
```

| Profile | Suites | Pairs Mode | Default Credit Budget |
|---|---|---|---:|
| `smoke` | `discovery,openapi-contract,clients` | n/a | 100 |
| `standard` | all 8 suites | `daily` (~65 pairs) + 52 diversity | 350 |
| `full` | all 8 suites | `weekly` (all 333 formats / ~3,152 pairs) + 52 diversity | 4500 |

Common runs:

```bash
# Fast smoke check
npx tsx bench/production/full-run.ts --profile smoke

# Standard full-feature sweep with automatic deep-sample prefetch
npx tsx bench/production/full-run.ts --profile standard --fetch-samples

# Explicit suite subset or targeted conversion pairs
npx tsx bench/production/full-run.ts --suites discovery,tools,platform
npx tsx bench/production/full-run.ts --suites pairs --pairs png->jpg,docx->pdf --raw-sync
```

## 4. The 8 Verification Suites

1. **`discovery`**: Public `/api/health`, edge 404 isolation (`/api/health/live`, `/api/health/conversion`, `/api/queue/stats`), `/api/formats`, `/api/v1/operations`, OpenAPI 3.1 specs, `/api/v1/ocr/languages`, `/api/keys/usage`, `/api/og`, SEO files, and fail-closed auth/adversarial/SSRF checks (0 credits charged).
2. **`convert-deep`**: `?raw=true` binary streaming, `Idempotency-Key` replay and 422 mismatch, `Prefer: respond-async`, `/api/convert` and `/api/convert/batch`, OCR (`eng`, `kor`, `eng+kor`, `json`, `hocr`, `alto`), PDF/A (`pdfa-1b/2b/3b`), `customFonts`, encrypted PDF open passwords, `/api/fetch-url`, `/api/storage/bundle`, and `/api/storage/multipart`.
3. **`tools`**: All 27 `/api/tools/**` endpoints (100% parity verified by unit test) with independent local CLI validators (`pdfinfo`, `pdftotext`, `qpdf`, `identify`, `exiftool`, `ffprobe`, `unzip`, `7z`).
4. **`platform`**: Website capture (`/api/capture/jobs`), v1 jobs and fan-out/fan-in DAG graphs, tus 1.0.0 and direct multipart uploads, `/api/v1/archives/inspect`, presets CRUD, storage credentials and disabled watched sources, signed URLs with HMAC-SHA256 cache/tamper checks, sandbox hashes, and paused webhooks plus deliveries/DLQ.
5. **`openapi-contract`**: Schemathesis-style live OpenAPI 3.1 contract & boundary conformance suite — validates `/api/v1/openapi.json` and `/api/openapi.json` with `@seriousme/openapi-schema-validator`, passively schema-validates every documented JSON/`problem+json` response observed from earlier suites via `ProbeClient.onResponse`, and actively probes safe negative/boundary inputs across all documented public operations (`not_a_server_error`, `status_code_conformance`, `content_type_conformance`, `response_schema_conformance`, 0 credits charged; skips auth, billing, account, and key-mutation routes).
6. **`clients`**: Live `sdk/cli` (`filefairy`), `sdk/typescript` (`FileFairyClient`), and `packages/filefairy-mcp` over stdio and Streamable HTTP.
7. **`browser`**: Production-safe Playwright E2E (`e2e/production-live.spec.ts`) across all 5 locales, public routes, preview modal, and real browser conversions with zero account mutations.
8. **`pairs`**: Conversion catalogue and 52-fixture diversity probe (`bench/production/run.ts`) with baseline regression gate and normalized failure clustering.

### Optional Local / Staging Schemathesis Fuzzing

For deeper property-based OpenAPI fuzzing against a **local or staging** server (never unthrottled against production), you can optionally run Schemathesis CLI against the live spec:

```bash
uvx schemathesis run http://127.0.0.1:3000/api/v1/openapi.json \
  --checks not_a_server_error,status_code_conformance,content_type_conformance,response_schema_conformance \
  --exclude-path-regex '^/api/(auth|billing|account|keys)'
```

## 5. Production Safety Guardrails

- **Bounded load**: `Governor` caps in-flight requests at 2, honors `429`/`503` `Retry-After` pauses, and probes `/api/health` every 20 jobs and after any 5xx.
- **Fail-closed breakers**: 5 consecutive 5xx responses, unexpected `401`/`403`, unhealthy backoff exhaustion, or time-cap expiry halts the run cleanly.
- **Credit protection**: Checks `GET /api/keys/usage` before and after the run, enforces `DEFAULT_CREDIT_RESERVE` (50 credits) and `--credit-budget`, and passes the remaining budget to `pairs`.
- **Automatic cleanup**: Every mutable entity uses a `qa-prod-test-<runId>-` prefix and is removed in reverse (LIFO) order in `finally`. Any cleanup error fails the run.
- **Strict validators**: `--strict-tools` is enabled by default so missing local validator binaries fail instead of passing silently. Pass `--no-strict-tools` only when intentionally running without full local tools.

## 6. Output Artifacts and Exit Codes

Each run writes to `--out` (default `bench-results/production-full-<timestamp>`):

- `full-report.json`: Machine-readable report with per-suite metrics, latency `p50`/`p95`, credit deltas, and case diagnostics.
- `full-report.md`: Executive Markdown table with every failed case, skipped case, cleanup error, and sub-runner links.
- `browser-playwright.json`: Raw Playwright JSON report (when `browser` runs).
- `pairs/production-probe.{json,md}` and `pairs/failure-classification.{json,md}` (when `pairs` runs).

Exit codes:

- `0`: Zero failed cases, zero cleanup errors, and no governor stop.
- `1`: One or more cases failed, cleanup failed, or the governor halted the run.
- `2`: Invalid CLI flags, missing API key, or failed sample prefetch.
