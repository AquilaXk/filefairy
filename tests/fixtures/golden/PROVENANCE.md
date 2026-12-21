# Additional golden fixtures

These committed fixtures give the production probe (`bench/production/samples.ts`) and local verification suites valid, representative inputs for formats that lack short permissively-licensed public samples.

- `media/photo-cd.pcd` (786,432 bytes, SHA-256 `8c7caeafac0ca6e8de3cba038a5c25577055111b2f388e9040d561006e02bad5`): 768x512 Kodak Photo CD Image Pac (`PCD_IPI` header at `0x800`, 4:2:0 YCC base resolution at sector 96) with a diagonal luminance gradient and four colour quadrants, written by `buildPcd` in `tests/helpers/image-format-builders.ts`.
- `media/golden-speech.spx` (21,238 bytes, SHA-256 `a4bd65fd617c0b268252e6d3f5bf781cc03fbaea2c8a39b07aaea89ff4c6bab6`): 16 kHz wideband mono Ogg Speex speech clip (7.89 s), encoded from `bench/corpus/speech.wav` with `speexenc --wideband --quality 6` (Xiph.Org Speex, BSD-3-Clause).
- `document/print-replica.azw4` (1,517 bytes, SHA-256 `0512da7735d39ba98c14773876387bcd8c3cf5b320c6bcad8bed22a609ac272c`): Amazon Print Replica PalmDB (`%MOP` compressed records wrapping a two-page Helvetica PDF), written by `buildAzw4` and `textPdf` in `tests/helpers/print-replica-builder.ts`.
- `font/macbinary-font.bin` (1,280 bytes, SHA-256 `cffe34cb53620db7d6f76474586006b52e546311ecc1f96014179c4e1f89b629`): MacBinary II font container (`FFIL`/`DMOV`, valid CRC-16/XMODEM) wrapping a resource fork `'sfnt'` TrueType outline font (`Golden Sans`), written by `buildMacBinary`, `buildDfont`, and `buildTrueTypeFont` in `tests/helpers/mac-font-containers.ts`.
