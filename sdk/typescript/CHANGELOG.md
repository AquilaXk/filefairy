# Changelog

All notable changes to `filefairy-sdk` (TypeScript/JavaScript) are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this package adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-26

### Added

- `retryJob` method and generated per-pair option schemas and engine version fields on `GET /api/formats`.
- Exported retry delay helpers (`DEFAULT_RETRY_BASE_DELAY_MS`, `MAX_RETRY_DELAY_MS`, `parseRetryAfterMs`, `parseRetryAfterHeaderMs`).
- Account quota usage (`getUsage`, `getQuotaUsage`) and webhook dead-letter queue (`listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`) methods.
- Generated OpenAPI types for account webhook subscription endpoints, `pdf -> json` structured OCR options, and `X-Storage-Key` headers on TUS upload responses.

### Changed

- Lowered the minimum supported runtime to Node.js `>=20.0.0`, targeted `es2022` in the ESM bundle, and guarded `instanceof File` checks for runtimes without a global `File`.
- Declared `"sideEffects": false` to enable bundler tree-shaking.
- Updated `uploadTus` to prefer `X-Storage-Key` before falling back to `EasyConvert-Storage-Key`.
- Updated `verifyWebhookSignature` to base64-decode Standard Webhooks `whsec_` signing secrets.
- Updated generated OpenAPI sync conversion deadline documentation to 90 seconds.

### Deprecated

- Marked `EasyConvertClient`, `EasyConvertClientConfig`, and `EasyConvertApiError` aliases for removal in `v2.0.0`; use `FileFairyClient`, `FileFairyClientConfig`, and `FileFairyApiError`.
- Marked `EasyConvert-Storage-Key` and `X-EasyConvert-*` OpenAPI headers for removal in API v2; use `X-Storage-Key` and Standard Webhooks headers (`Webhook-Signature`, `Webhook-Timestamp`, `Webhook-Id`, and payload `event`).

## [1.0.1] - 2026-12-21

### Changed

- Synchronized release version and publish metadata across the FileFairy TypeScript, CLI, and Python SDK packages.

## [1.0.0] - 2026-12-21

### Added

- Initial public release of `filefairy-sdk` with dual ESM and CommonJS entrypoints and TypeScript declarations.
- `FileFairyClient` and `FileFairyApiError` covering conversions, async job polling and cancellation, graph and named-task jobs, TUS and direct multipart uploads, presets, watched sources, storage credentials, signed URLs, sandbox hashes, OCR languages, archive inspection, webhook secret rotation, and idempotent retries.
- Typed `openapi-fetch` client exposed on `client.api` for full OpenAPI endpoint coverage.
