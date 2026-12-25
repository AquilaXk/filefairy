# Changelog

All notable changes to `filefairy-format-signatures` are recorded in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.1] - 2026-12-26

### Changed

- Lowered `engines.node` from `>=24.0.0` to `>=20.0.0` and the esbuild bundle target to `node20`.
- Declared `"sideEffects": false` and annotated lookup-table initializers as pure for bundler tree-shaking.
- Moved package source files directly under `packages/filefairy-format-signatures/src/` with no public API changes.

## [1.0.0] - 2026-12-21

### Added

- Initial public release with zero runtime dependencies, dual ESM and CommonJS entrypoints, and self-contained TypeScript declarations.
- Fail-closed magic-byte MIME sniffer, container signature rules, OLE2/CFBF compound-file inspector, UTF-16LE text heuristic, and extension-spoof detector (`FileExtensionSpoofError`).
