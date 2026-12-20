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
