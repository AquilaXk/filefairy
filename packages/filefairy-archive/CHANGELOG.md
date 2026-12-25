# Changelog

All notable changes to `filefairy-archive` are recorded in this file.
The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.1] - 2026-12-26

### Changed

- Lowered `engines.node` from `>=24.0.0` to `>=20.0.0` and the esbuild bundle target to `node20`, adding an IEEE 802.3 CRC-32 fallback for Node 20.0–20.14 and 22.0–22.1 while keeping native `zlib.crc32` on newer runtimes.
- Declared `"sideEffects": false` and annotated lookup-table initializers as pure for bundler tree-shaking.
- Moved package source files directly under `packages/filefairy-archive/src/` with no public API changes.

## [1.0.0] - 2026-12-21

### Added

- Initial public release with dual ESM and CommonJS entrypoints and self-contained TypeScript declarations.
- In-process, fail-closed readers for ACE 1.0/2.0, ALZ, SEA ARC, Classic HFS, RZIP (`.rz`), and stored RAR 4.x archives.
- Path-traversal and archive-bomb limits, entry collision policies, glob matching helpers, and typed archive error classes.
