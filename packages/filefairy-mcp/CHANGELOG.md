# Changelog

All notable changes to `filefairy-mcp` are recorded in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added the `--timeout <ms>` CLI flag to override request timeouts.

### Changed

- Lowered `engines.node` from `>=24.0.0` to `>=20.0.0` and the esbuild bundle target to `node20`.
- Raised the default `convert_file` timeout to 95 s to match the 90 s synchronous conversion deadline while keeping 30 s for fast metadata and job control calls.
- Declared `"sideEffects": ["./bin/filefairy-mcp.mjs"]` so library imports tree-shake cleanly.

### Fixed

- Removed `filePath` from `create_job` required schema fields and allowed `tasks` to accept either an object or an array.
- Enforced fail-closed memory limits on stdio line buffers (16 MiB), uploaded local files (256 MiB), and inline base64 `download_result` payloads without `outputPath` (4 MiB).
- Isolated per-line errors in `serveStdio` so one failed line cannot stall subsequent requests.
- Returned JSON-RPC 2.0 `-32600 Invalid Request` with `id: null` for malformed request objects lacking `id` while preserving notification handling.
- Preserved base URL path prefixes when building API request URLs.
- Recursively redacted nested secret fields (`password`, `userPassword`, `ownerPassword`, `secret`, `apiKey`, `webhookSecret`, `token`) inside tool arguments on errors.
- Rejected missing or flag-like values for value-taking CLI flags in `parseCliArgs`.

## [1.0.0] - 2026-12-22

### Added

- Initial release of the zero-dependency stdio JSON-RPC 2.0 Model Context Protocol server and `filefairy-mcp` CLI binary.
- Eight FileFairy API tools (`list_formats`, `convert_file`, `create_job`, `get_job`, `wait_for_job`, `list_jobs`, `cancel_job`, `download_result`) with origin-scoped bearer authentication and API key redaction.
