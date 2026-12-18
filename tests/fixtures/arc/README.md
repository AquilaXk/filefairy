Real ARC sample archives
========================

The files in this directory are real SEA ARC archives written by archive programs,
not by the reader under test. They are test data of permissively licensed projects,
taken at pinned commits.

`fruits.arc`, `fruits.old.arc` and `fruits.old.padded.arc` come from the test
fixtures of the MIT-licensed unblob archive extraction framework at commit
f07f7d793aef3698e1036cba7818fc3bd3871f25 (`tests/integration/archive/arc/__input__/`).
`fruits.old.arc` uses the old 25-byte method 1 header; `fruits.old.padded.arc` is
the same archive with zero padding before and after it. The license of the
repository is the MIT License (its LICENSE file). `fruits.arc` is also the QA
sample `arc.arc`.

`cpm.arc`, `crunch.arc`, `crunch_clear.arc`, `license_cypted.arc`,
`squash_clear.arc`, `squashed.arc`, `store.arc` and `wrongcrc16.arc` come from the
test fixtures of mkrueger/unarc-rs at commit 02e19cc3
(`crates/unarc-rs/tests/arc/`). They were written by SEA ARC 5.21 (the squeezed and
RLE90 entries, the crunched and squashed entries, the cleared tables and the stored
entries) or contain the project's Apache-2.0 LICENSE text as their payload. The
project is licensed under MIT OR Apache-2.0 (its Cargo.toml and LICENSE).
`license_cypted.arc` uses the password `SECRET` with the repeating-XOR scheme;
`wrongcrc16.arc` carries a wrong CRC-16 on purpose.
