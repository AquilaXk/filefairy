Test ACE archives
=================

The two files in this directory are real ACE archives written by ACE archivers
(not by the reader under test). They come from the Apache-2.0 test suite of the
`unarc-rs` project (`crates/unarc-rs/tests/ace/` at commit
`02e19cc3870965c68ecafb1846fb4a6d473ef50c`, Apache License 2.0). Both hold the
same member, `LICENSE`: the Apache License 2.0 text (11,357 bytes, CRC-32
`7b5d04bc`). The expected entry paths, lengths, methods and CRC-32 values are
literals in `tests/archive-ace-reader.test.ts`.

- `license1.ace` (4,047 bytes, SHA-256 `c457c207063a9194735c56e395d08d62f8f9195f0cd52b8d9c2c19f7673bef2d`):
  solid archive, member compressed with ACE 1.0 LZ77 (method 1).
- `license2.ace` (4,047 bytes, SHA-256 `40f3d9421290b4a5cca916cf7a986338ea8c06e181e41dfee5ef927424fe16d6`):
  solid archive, member compressed with ACE 2.0 blocked mode (method 2).

The synthesized archives in `tests/helpers/ace-archive.ts` are written by the
test helper from the container layout for stored, encrypted, split-volume,
64-bit, self-extracting-stub and unsafe-name cases.
