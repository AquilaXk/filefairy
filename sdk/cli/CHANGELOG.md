# Changelog

All notable changes to `filefairy-cli` are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this package adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-26

### Added

- `usage` command for checking account credits and recent charges.
- `dlq list|get|replay|delete|clear` (aliased as `webhooks dlq`) commands for inspecting and replaying failed webhook deliveries.
- Exported `parseCliRetryDelayMs` helper and `--max-retries` / `Retry-After` backoff documentation.

### Changed

- Declared `engines.node` as `>=20.0.0` to match the documented Node.js 20+ runtime requirement.
- Added `"sideEffects": ["./bin/filefairy.mjs"]` so programmatic imports from `filefairy-cli` are tree-shakeable.

## [1.0.1] - 2026-12-21

### Changed

- Synchronized release version and publish metadata across the FileFairy SDK packages.

## [1.0.0] - 2026-12-21

### Added

- Initial public release of the zero-dependency ESM `filefairy` CLI supporting file conversions, async job management, format discovery, presets, watched sources, storage credentials, sandbox hashes, archive inspection, OCR language listing, and local HMAC-SHA256 Signed URL generation.
