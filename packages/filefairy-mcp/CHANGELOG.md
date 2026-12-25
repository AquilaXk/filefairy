# Changelog

All notable changes to `filefairy-mcp` are recorded in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-26

### Added

- Initial release of the zero-dependency stdio JSON-RPC 2.0 Model Context Protocol server and `filefairy-mcp` CLI binary targeting Node.js `>=20.0.0` (esbuild `node20` bundle target) with `"sideEffects": ["./bin/filefairy-mcp.mjs"]`.
- Eight FileFairy API tools (`list_formats`, `convert_file`, `create_job`, `get_job`, `wait_for_job`, `list_jobs`, `cancel_job`, `download_result`) with origin-scoped bearer authentication, base URL path-prefix preservation, optional `filePath` and object-or-array `tasks` support on `create_job`, and recursive redaction of nested secret fields (`password`, `userPassword`, `ownerPassword`, `secret`, `apiKey`, `webhookSecret`, `token`) in tool-argument error reports.
- `--timeout <ms>` CLI flag to override request timeouts, with a 95 s default for `convert_file` (matching the 90 s synchronous conversion deadline) and a 30 s default for fast metadata and job control calls, plus strict validation of value-taking CLI flags in `parseCliArgs`.
- Fail-closed memory limits on stdio line buffers (16 MiB), uploaded local files (256 MiB), and inline base64 `download_result` payloads without `outputPath` (4 MiB), per-line error isolation in `serveStdio`, and JSON-RPC 2.0 `-32600 Invalid Request` responses (`id: null`) for malformed request objects lacking `id` while preserving notification handling.
