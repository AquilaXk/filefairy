# ezdwf (translated to TypeScript)

- Source: https://github.com/monozukuri-ai/ezdwf (a read-only parser of 2D DWF and DWFx files, Rust and Python), version 0.0.16 of `crates/ezdwf-core`.
- Commit: `ec8548d0ca7fba4355d8611e0474afde2bc1c446` (main, "legacy binary").
- Licence: MIT, Copyright (c) 2026 neka-nat (the text is in `LICENSE` next to this file; every file header names it).
- What it is: a translation of the Rust parser to TypeScript, function by function. It is not a byte copy: Rust types become TypeScript types, the crates it calls (`zip`, `quick-xml`, `flate2`, `ttf-parser`) are replaced by the repository's own ZIP reader, SAX parser, `node:zlib` and SFNT/glyf readers, and `Arc` snapshots are shared objects. The control flow, record layouts, limits and error messages follow the source.
- The Autodesk DWF/W2D specification and the behaviour of the open readers of the format were used to check what the Rust code does; no source of `flyfish-dev/dwf-viewer` (AGPL-3.0) was read.
- The `samples/` of the source repository are not used and not copied: its `samples/README.md` and `manifest.json` list third-party downloads whose redistribution terms the author could not confirm (`local-download-only`). The samples this repository tests with are pinned by URL and SHA-256 in `bench/realworld/manifest.json`.

## Files

| TypeScript | Rust (`crates/ezdwf-core/src/`) | SHA-256 of the Rust file |
| --- | --- | --- |
| `dwf-error.ts` | `error.rs` | `8bfb9b5d7038f40fe90373c896bd4e234994857e6d8dc8667621e813c64eb25d` |
| `dwf-options.ts` | `options.rs` | `d5d043b9ceff3d24e18410a6268cee86604edfe4a1ea294f110655353d75eafa` |
| `dwf-format.ts`, `dwf-model.ts` | `format.rs`, `model.rs` | `b9880869183613aa2d2ba02c2700d7d7c7a9fbaea82d9010a613b6b583f731ab`, `2492aecd1bb9aa2ddfce1613cbb1ee76eb58518b8c0eecf84bb2f8f84918c90f` |
| `dwf-archive.ts` | `package/archive.rs`, `package/path.rs` | `b9d429e8d7f8c35d45232429f5cdc331d70d69af3a1acf7abb0543b5a19a4ca8`, `c11809a79cac85f6a0bbc0263a178271a5a2b8e576a9c6efb8f893a92126a506` |
| `dwf-xml.ts` | `package/xml.rs` | `1c0bcdbf06ab077924cfa89dd4b7a44cf8e1a194e8aaf9766cd601049cc593d8` |
| `dwf-package.ts` | `package/mod.rs`, `package/manifest.rs`, `package/eplot.rs` | `2052be328dc48f587591d223f6631ad816285bb446d10e378d62f221e8f98046`, `627720ea11a1fe737a4584cb976b88cad206f2c311b9d3e771d1eaa57a4b7183`, `9928ff42abf0bbff543a043612377c7ad5869c8b724e4dd1d2af0febf31166e8` |
| `w2d-model.ts` | `w2d/model.rs` | `201cfa77723ba32b33d0300c7b8742a3d3ac0ed4346637e087e532d896e2aeae` |
| `w2d-ascii.ts` | `w2d/ascii.rs` | `33ad628e46ce5a7e833bdbae9c139e749531a0066f94087c13895d2f7dc529c4` |
| `w2d-compression.ts` | `w2d/compression.rs` | `6e6df5e13043a64dbb4e790b06ef517bf233e16df0364e7dafec08c488f1828b` |
| `w2d-decoder.ts` | `w2d/decoder.rs` | `ae490a92a32ae37567c07d81233a2cda610abebf174fcec2b9e29ef82f41245b` |
| `dwfx-model.ts` | `dwfx/model.rs` | `2338552ac5ddd1a7738e5fbce7f288ef763830a8f4b3cc1d95a49bd8c371946d` |
| `dwfx-path.ts` | `dwfx/path.rs` | `106fd99f13cde9d98458be938c0a2774c0f65bdee06ad6e3343b71d94dc512db` |
| `dwfx-font.ts` | `dwfx/font.rs` | `fd6c57fd9c3cda2f3da6317d37dd4f0adf2f6f03b639ee742d2ff0d42dcd3fd8` |
| `dwfx-parser.ts` | `dwfx/parser.rs` | `9391baa288f8f0557f39753cb305cd9f95c213d542514b3660cf3af80f23580e` |
| `normalized.ts`, `normalized-xps.ts` | `normalized.rs` | `d70cfba308772c1815387cfabb5682f50b0a859767d16f5fd5c3c4ef2cfee218` |
| `w2d-raster.ts` | `raster.rs` (the Group 4 and TIFF parts) | `a782aa2dd092fdbf087442075169019763b6d166a0f2098b734715d14ee3ce87` |
| `rust-parse.ts` | (the `str::parse` calls of all of them) | |

## Not translated

- `raster.rs` (the PNG encoding of the pictures; its Group 4 and TIFF parts are `w2d-raster.ts`) and `dwfx/raster.rs` (image metadata): the repository's image library and `cad-dwf-images.ts` do that; `dwfx-parser.ts` reads the pixel size and density of an image brush from it.
- The Python package, the command line, the Matplotlib and SVG renderers, the fuzz targets and the tests of the Rust crate.
- XPS gradient brushes (`LinearGradientBrush`, `RadialGradientBrush`), `VisualBrush` (inline and `StaticResource`, bounded at depth `8` with cycle detection), opacity masks remain outside the scope of `XpsShared` only for `ContextColor` stops (`unsupported_xps_brush`), while gradient, image and visual brushes now normalize and render cleanly; a Canvas keeps its transform, clip and opacity. The reference formats catalogue offers no DWFx input, so the sheets of a DWFx file are drawn from solid, gradient, image and visual brushes, paths and packaged-font glyph outlines.
- TrueType collections and CFF (`OTTO`) fonts in a DWFx package: the glyphs of such a font fall back to the Unicode string, as the Rust code does for a font it cannot parse.

## Local changes

- `dwf-archive.ts`: an entry is validated once per archive via `validateZipArchive` and streamed individually via `readValidatedZipEntry` (`archive-zip-reader.ts`, with `zlib.createInflateRaw` streaming directly into a pre-sized buffer when `uncompressedSize > 16 MiB`), which checks each local header against the central directory, refuses overlapping entries and a CRC-32 mismatch, and finds a prefix shift from the end records.
- `w2d-compression.ts`: the zlib stream of a compressed W2D block is read with `zlib.inflateSync` and the preset dictionary; `engine.bytesWritten` is the number of bytes the stream consumed. The dictionary is generated as in the source and its Adler-32 (0x5CBC15B9) is checked by `tests/ezdwf-port.test.ts`.
- `dwfx-parser.ts`: one pass over the FixedPage events with a stack of resource scopes, in place of the Rust pre-pass that keyed scopes by byte offset. Adds `openDwfxPackage`, `streamDwfxPages`, `BrushAccumulator`, `VisualParseContext`, recursive glyph/image hydration inside `VisualBrush`, and `LinearGradientBrush` / `RadialGradientBrush` / `VisualBrush` parsing with `MAX_XPS_VISUAL_BRUSH_DEPTH = 8` and cycle detection.
- `dwfx-font.ts`: wraps SFNT parse errors from `decodeSfnt` into `GlyphOutlineError` so fuzzed/malformed embedded `.odttf` fonts fall back to Unicode strings instead of aborting the package.
- `dwf-xml.ts`: NUL bytes after the root element of an XML document are dropped before the SAX parser reads it (a quick-xml reader takes them for text outside the root; 10 of the 35 DWF 6 packages among 64 files of one public collection carry one at the end of `manifest.xml`).
- `dwf-package.ts`: `openDwfPackage` parses manifest and descriptors upfront without decoding W2D streams, `decodeSectionStreams` inflates and decodes one section at a time, and `inspectPackage` preserves `maxSheets` eager compatibility over them.
- `w2d-raster.ts` (new in the translation of `raster.rs`): the `fax` crate's `decode_g4` is EasyConvert's clean-room ITU-T T.4/T.6 decoder (`../../ccitt-fax-decoder.ts`); the TIFF reader follows `tiff_bilevel_rows` and `Tiff::tags`; a TIFF strip of Group 3 (compression 3, T4Options bit 0 for two dimensions) is decoded where the source refuses it; `group3x_mapped` (opcode 0x0003, refused by the source) is read as the WHIP description of the Draw Image opcode gives it (a 2-bit method in front of each raster: 00 CCITT Group 3 runs, 01 the same XOR the previous raster, 10 uncompressed bits, 11 reserved; rasters follow each other bit by bit, and the last is padded to a byte). No file with that opcode was found among the 114 DWF files read (the descriptions of 0x0003 and the other opcodes are in the W2D format notes at paulbourke.net/dataformats/whip), so it is tested with rasters written by the encoder of `tests/ezdwf-raster.test.ts`, and the bit polarity (the black runs are the 1 bits, as for a Group 4 picture) is an assumption. The decoded rows are packed bits; a picture of over 100 million pixels or a width over 65,535 is refused.
- `w2d-entity-store.ts` and `normalized-list.ts` (new, not in the Rust source): `W2dStream.entities` is a `W2dEntityStore`, the entities in typed arrays (a record of 36 bytes and the coordinates as 64-bit floats, in blocks of 2 MB that are never copied), where the Rust `Vec<W2dEntity>` is a list of objects (about 700 bytes for each entity here). `at(index)` builds the `W2dEntity` of the Rust model. `W2dStream.logicalBounds` is the store's own pass over its coordinates. `normalized.ts` builds the `NormalizedEntity` of a W2D stream when a writer reads it (`StreamEntityList`, `ChainedEntityList`), with the transform of the stream and a style for each rendition; an entity of a DWFx sheet and the tests keep arrays. Every value equals the one the eager normalization gave: the entities, bounds, SVG and DXF of 133 files were compared by hash before and after (entry 530).
- `w2d-decoder.ts`: `emit` pushes into the store; `sharedRendition` keeps a pool of the snapshots it made, by a short key of the pen, so that a pen the stream comes back to is not copied again (a drawing of 337,365 entities had 90,000 snapshots of 7 objects each).
