# Changelog

All notable changes to `filefairy-subtitles` are recorded in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.1] - 2026-12-26

### Changed

- Lowered `engines.node` from `>=24.0.0` to `>=20.0.0` and the esbuild bundle target to `node20`.
- Declared `"sideEffects": false` for bundler tree-shaking.
- Moved package source files directly under `packages/filefairy-subtitles/src/` with no public API changes.

## [1.0.0] - 2026-12-21

### Added

- Initial public release with zero runtime dependencies, dual ESM and CommonJS entrypoints, and self-contained TypeScript declarations.
- Subtitle structure parser, header sniffer, cue counter, BOM decoder, and format metadata for SRT, WebVTT, ASS, SSA, and MicroDVD.
