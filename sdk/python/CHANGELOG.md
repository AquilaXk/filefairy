# Changelog

All notable changes to `filefairy-sdk` (Python) are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this package adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-26

### Added

- `retry_job` method and generated per-pair option schema models.
- Exported `parse_retry_after_seconds` and `compute_retry_delay_seconds` retry helpers.
- Account quota usage (`get_usage`, `get_quota_usage`) and webhook dead-letter queue (`list_dlq_entries`, `get_dlq_entry`, `replay_dlq_entry`, `delete_dlq_entry`, `clear_dlq`) methods.
- Generated models and endpoints for account webhook subscriptions and `pdf -> json` structured OCR options.

### Changed

- Updated `upload_tus` to prefer `X-Storage-Key` before falling back to `EasyConvert-Storage-Key`.
- Updated `verify_webhook_signature` to base64-decode Standard Webhooks `whsec_` signing secrets.

### Deprecated

- Documented `EasyConvertClient` and `EasyConvertApiError` aliases as scheduled for removal in `v2.0.0`; use `FileFairyClient` and `FileFairyApiError`.

## [1.0.1] - 2026-12-21

### Changed

- Synchronized release version and publish metadata across the FileFairy TypeScript, CLI, and Python SDK packages.

## [1.0.0] - 2026-12-21

### Added

- Initial public release of `filefairy-sdk` (`filefairy`) with `FileFairyClient`, `FileFairyApiError`, generated `attrs`/`httpx2` models, streaming TUS and multipart uploads, async job management, presets, watched sources, storage credentials, signed URLs, sandbox hashes, OCR languages, archive inspection, webhook secret rotation, and idempotent retries.
