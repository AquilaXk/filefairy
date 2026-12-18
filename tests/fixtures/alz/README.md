Public-domain ALZ sample archives
================================

The files in this directory are ALZ archives released into the public domain
under CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/). They were
written by archive programs, not by the reader under test. The
expected entry paths, lengths and CRC-32 values are literals in
`tests/archive-alz-reader.test.ts`.

`enc_store.alz` and `enc_deflate.alz` use the password `test1234`.
`split_store.alz` is the first volume of a multi-volume set whose later volumes
are not included; `split_store.a00` is a later volume of that set.
