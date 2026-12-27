# Production probe provenance

QA standing order: use starred open-source code as much as possible and record where it came from, or why nothing fits. Checked on
2026-12-04 through the public repository metadata (stars, licence, default-branch commit). No source of the repositories below is copied into
this directory, and the behaviour is the one of their documented use; each row names the behaviour that the probe follows and where it follows it.

| Repository | Stars | Licence | Commit checked | What the probe takes from it | Where |
|---|---|---|---|---|---|
| sindresorhus/p-limit (`index.js`) | 2,950 | MIT | a8a6fbec4e0e | Run a list of tasks with at most N in flight, taking the next item when one finishes, results in input order. Written afresh (the list is cut short on a stop, which p-limit does not do), so no code is carried over. | `protect.ts` `runLimited` |
| sindresorhus/p-retry (`index.js`) | 1,042 | MIT | ac3c4cdb7f01 | Retry only the failures that can pass on a second try (429 and 503) and give any other answer as final, with a bounded number of retries and a wait that grows with the try. The delay itself is `retryDelayMs` of `bench/http-retry.ts`, which already follows urllib3's `Retry-After` handling. | `execute.ts` `sendUpload`, `protect.ts` `busy` |
| grafana/k6 (`metrics/thresholds.go`) | 32,466 | AGPL-3.0 | 9ef3a72591c7 | Behaviour only, from its documentation, and no source read or copied (AGPL): pass/fail thresholds on a run's metrics (a latency percentile, an error rate) and an abort of the run when a threshold cannot recover. The gate's family p50 ratio, pass-rate and quality tolerances and the stop after consecutive 5xx are that idea with our names. | `gate.ts`, `protect.ts` `serverFailed` |
| prometheus/blackbox_exporter (`prober/http.go`) | 5,980 | Apache-2.0 | 1309f2102625 | The shape of a black-box HTTP probe: one request with its own timeout, redirects not followed, the body read to a bound, the status and the body judged as separate checks, timing split into phases (connect, wait, transfer). | `client.ts`, `execute.ts` |
| mcollina/autocannon | 8,548 | MIT | aa55bd5cf026 | Not used. It is a load generator (many connections, latency histograms); the probe sends at most two requests at a time, judges each output with independent readers and keeps one number per pair, so none of its code fits. | |
| C2SP/wycheproof | 3,900+ | Apache-2.0 | behaviour only | Explicit `valid` vs `typed-error` test-vector expectation model used to separate negative corrupt-input assertions from normal baseline pairs. No code copied. | `gate.ts`, `classify.ts`, `../corpus/diversity.ts` |
| google/clusterfuzz | 5,600+ | Apache-2.0 | behaviour only | Normalized failure-signature clustering (stripping volatile UUIDs, digests, timestamps, temp paths, and numeric byte/time counts) so repeated root causes across thousands of pairs group into one triage cluster. No code copied. | `classify.ts` |

Practice, not code: the Google SRE book chapters "Monitoring Distributed Systems" (black-box probing next to white-box monitoring, latency
and errors as the signals) and "Handling Overload" and "Addressing Cascading Failures" (a client that retries within a budget, honours the
server's request to back off and stops when the service is down, instead of adding load).

Already in the repository and reused as it stands: `scripts/run-canary-probe.mjs` (timeout, manual redirects, bounded read, secret
scrubbing: the same helpers, written in TypeScript in `client.ts`), `bench/http-retry.ts` (`retryDelayMs`), `bench/realworld/fetch.ts` and
`manifest.ts` (digest-checked corpus samples), `bench/realworld/output-check.ts` (the output judge), `bench/realworld/report.ts` (entry 512's
bound on unreachable samples), `bench/measure.ts` and `tests/helpers/ffmpeg-measure.ts` (SSIM, duration), `bench/text-metrics.ts` and
`bench/office-words.ts` (word F1 and source text).

## Deep scenario internet samples (`deep-samples-manifest.json`)

Every internet sample pinned in `bench/production/deep-samples-manifest.json` is fetched at runtime into `~/.cache/easyconvert-realworld/deep-samples/internet/` by `bench/production/fetch-samples.ts`, SHA-256 verified against the manifest, and never committed to git. All 13 samples carry permissive or open-corpus licenses verified on 2026-12-27.

| ID | Scenario | Filename | Format | Bytes | License | Source & Pinned URL | SHA-256 |
|---|---|---|---|---:|---|---|---|
| `deep-exif-jpeg` | `exif-jpeg` | `exif-gps-orientation.jpg` | `jpg` | 20,844 | Apache-2.0 | `apache/tika` @ `67c71c1e8724` (`https://raw.githubusercontent.com/apache/tika/67c71c1e8724d951ff2190a8f5e9940fcb825a0b/tika-parsers/tika-parsers-standard/tika-parsers-standard-modules/tika-parser-image-module/src/test/resources/test-documents/testJPEG_GEO_2.jpg`) | `385765e0b2c5846b950c7aff8c4aad38b47193f6e90042f933025e6b07665c34` |
| `deep-animated-gif` | `animated-gif` | `animated-31f.gif` | `gif` | 85,539 | MIT-CMU | `python-pillow/Pillow` @ `c618d56cd15a` (`https://raw.githubusercontent.com/python-pillow/Pillow/c618d56cd15a1c4ae79306462851f2850af16ac4/Tests/images/chi.gif`) | `4d036f172c9f7cf6ad076e8f1af5dba85425e6f8ac97fa5db280ad67239a54e6` |
| `deep-animated-webp` | `animated-webp` | `animated-42f.webp` | `webp` | 207,838 | MIT-CMU | `python-pillow/Pillow` @ `c618d56cd15a` (`https://raw.githubusercontent.com/python-pillow/Pillow/c618d56cd15a1c4ae79306462851f2850af16ac4/Tests/images/iss634.webp`) | `e000f2c68d1dcbe0cb9b399e6f67031e624f9f1769950efad94e45596cf96f19` |
| `deep-alac-m4a` | `alac-m4a` | `alac-stereo.m4a` | `alac` | 1,375,593 | LGPL-2.1+ | FFmpeg FATE test suite (`https://fate-suite.ffmpeg.org/lossless-audio/inside.m4a`) | `882dd6d3636175459564df1be2c17719bf0df3d5842ff3a03c59f8a32774bf0b` |
| `deep-ultrahdr-jpg` | `ultrahdr-jpg` | `ultrahdr-gainmap.jpg` | `ultrahdr` | 48,197 | MIT-CMU | `python-pillow/Pillow` @ `c618d56cd15a` (`https://raw.githubusercontent.com/python-pillow/Pillow/c618d56cd15a1c4ae79306462851f2850af16ac4/Tests/images/ultrahdr.jpg`) | `50f8cdfc216b5b760b07f99a5a8cb17a2960a7e4bd1b4f9eeb2cc84e9a16a693` |
| `deep-pdfa-2b` | `pdfa-2b` | `verapdf-pdfa-2b.pdf` | `pdfa` | 393,545 | MPL-2.0 | `veraPDF/veraPDF-corpus` @ `bb75f4f0073d` (`https://raw.githubusercontent.com/veraPDF/veraPDF-corpus/bb75f4f0073d9350dfd058c0162a367e6fadf25e/PDF_A-2b/6.2%20Graphics/6.2.4.4%20Separation%20and%20DeviceN%20colour%20spaces/veraPDF%20test%20suite%206-2-4-4-t02-pass-a.pdf`) | `a5bd28bbb4952540e7e2f6b3ebcb5ecc080cc2ddafeefc0db5830d595530c8df` |
| `deep-pdfa-3b` | `pdfa-3b` | `verapdf-pdfa-3b.pdf` | `pdfa` | 164,656 | MPL-2.0 | `veraPDF/veraPDF-corpus` @ `bb75f4f0073d` (`https://raw.githubusercontent.com/veraPDF/veraPDF-corpus/bb75f4f0073d9350dfd058c0162a367e6fadf25e/PDF_A-3b/6.8%20Embedded%20files/veraPDF%20test%20suite%206-8-t02-pass-c.pdf`) | `55c7cf316f78726f83c8a8545ff9a9be7d8628a47867aebec7bf4841d6cdb0dc` |
| `deep-ocr-en-scan` | `ocr-en-scan` | `ocr-en-phototest.tif` | `tiff` | 38,668 | Apache-2.0 | `tesseract-ocr/test` @ `232ff181c665` (`https://raw.githubusercontent.com/tesseract-ocr/test/232ff181c66516116ec0e84c4963f70de15050fd/testing/phototest.tif`) | `d2241a1eb6d6cd2eb6544b8e228c2862c852b7467d16ed636caa32179b780692` |
| `deep-ocr-ko-scan` | `ocr-ko-scan` | `ocr-ko-roadsign.png` | `png` | 225,531 | Apache-2.0 | `JaidedAI/EasyOCR` @ `2f77e2e8125d` (`https://raw.githubusercontent.com/JaidedAI/EasyOCR/2f77e2e8125d666af859a57d49014731ecbf40c6/examples/korean.png`) | `702c3dcc04ac968ea023aee6466d201fe98ec313b84c68de85e1a5e70888998e` |
| `deep-multitrack-video` | `multitrack-video` | `multitrack-ass-subtitles.mkv` | `mkv` | 109,804 | Apache-2.0 | `androidx/media` @ `c2ad13e8f34b` (`https://raw.githubusercontent.com/androidx/media/c2ad13e8f34b72c4b4bf63bfa0af811e0f129e14/libraries/test_data/src/test/assets/media/mkv/sample_with_ass_subtitles.mkv`) | `c031e8bab37cda0e759b2aa7a8113a423432ce9e86c6465890926008e73d3b65` |
| `deep-real-man` | `real-man` | `bsdtar.man` | `man` | 42,560 | BSD-2-Clause | `libarchive/libarchive` @ `2d3a85391019` (`https://raw.githubusercontent.com/libarchive/libarchive/2d3a853910193791ca11e71784542603e17f4924/tar/bsdtar.1`) | `a939cbd8477ade83fa0aec41c7fdea9dafd8109d43dcd4f0b77fc9b5ed28f4b5` |
| `deep-real-log` | `real-log` | `tree-construction.log` | `log` | 1,504 | BSD-3-Clause | `biopython/biopython` @ `a8186738bec5` (`https://raw.githubusercontent.com/biopython/biopython/a8186738bec5b9ef488a0e2b014f45f231c270a9/Tests/TreeConstruction/test.log`) | `591c55f813924d4697f1ccda740f936f44da08ee135071b6285d826709daf4a7` |
| `deep-real-tab` | `real-tab` | `blast-mirna.tab` | `tab` | 20,642 | BSD-3-Clause | `biopython/biopython` @ `a8186738bec5` (`https://raw.githubusercontent.com/biopython/biopython/a8186738bec5b9ef488a0e2b014f45f231c270a9/Tests/Blast/mirna.tab`) | `959bcda8f8492c4a7bf8a40e07c7c781d99b2bbccb8f3b83346c8137d7f9f9d1` |
