# Service metrics and objectives

This page says what the service measures about itself, how an operator reads it, and the objectives (availability and latency per family) that those measures are held against. The choices behind it are entry 179 of [policy-decisions.md](policy-decisions.md).

The Prometheus alert rules on these metrics live in [`deploy/oci/prometheus-alerts.yml`](../deploy/oci/prometheus-alerts.yml) and link each alert to its runbook entry in [`docs/operations/alerts.md`](operations/alerts.md): [`EasyConvertErrorBudgetBurn`](operations/alerts.md#alert-error-budget-burn), [`EasyConvertQueueAgeHigh`](operations/alerts.md#alert-queue-age), [`EasyConvertWorkerRestarts`](operations/alerts.md#alert-worker-restarts), [`EasyConvertBillingUnmatched`](operations/alerts.md#alert-billing-unmatched), [`EasyConvertAuthMailBudgetWarning`](operations/alerts.md#alert-auth-mail-budget-warn), [`EasyConvertAuthMailBudgetReached`](operations/alerts.md#alert-auth-mail-budget), [`EasyConvertRedisBackupFailed`](operations/alerts.md#alert-redis-backup-failed), and [`EasyConvertRedisBackupStale`](operations/alerts.md#alert-redis-backup-stale). Alongside them, the scheduled readiness probe (`.github/workflows/uptime.yml`, entry 173) checks public reachability from outside the host.

## The metrics

Each process serves them as text (the Prometheus exposition format) on `GET /metrics` of a listener of its own: the web process on port 9464, the worker on port 9465. The listener is internal:

- `docker-compose.prod.yml` publishes neither port, and the nginx site has no route to them (it refuses `/metrics` and `/api/metrics` too). Nothing outside the host can read them.
- In production (`docker-compose.prod.yml`, profile `monitoring`), `easyconvert-prometheus` ([`deploy/oci/prometheus.yml`](../deploy/oci/prometheus.yml)) scrapes `web:9464` (`job="easyconvert-web"`), every worker container on `9465` (`job="easyconvert-worker"` via Compose DNS `A` discovery), and the host Redis backup metrics on `redis-backup-metrics:9100` (`job="easyconvert-redis-backup"`, read from the textfile the backup script writes), evaluates [`deploy/oci/prometheus-alerts.yml`](../deploy/oci/prometheus-alerts.yml), and forwards paging alerts to `easyconvert-alertmanager` ([`deploy/oci/alertmanager.yml`](../deploy/oci/alertmanager.yml)), which `deploy/oci/deploy.sh` enables automatically when `ALERTMANAGER_WEBHOOK_URL` is set in `EASYCONVERT_ENV`. You can also read a process directly on the host: `docker compose exec -T web node -e "fetch('http://127.0.0.1:9464/metrics').then(r=>r.text()).then(console.log)"`, and the same in a worker container with 9465.
- `METRICS_PORT` changes the port (`0` turns the listener off) and `METRICS_HOST` the address ([configuration.md](configuration.md)).

Every label value comes from a closed list (`src/lib/metrics/labels.ts`); nothing from a request (file name, user, job, option, address) is a label, and the series count has a fixed upper bound.

| Label | Values |
|---|---|
| `family` | the category of the source format in the format registry: `image`, `document`, `archive`, `video`, `audio`, `ebook`, `spreadsheet`, `presentation`, `data`, `vector`, `font`, `cad`; `unknown` when the source is not known |
| `outcome` | `ok` (status below 400); `refused` (4xx: the service turned the request away, the client's to fix); `failed` (5xx); `timed_out` (504, the conversion ran past its deadline) |
| `route` | `convert` (`/api/convert`), `convert/batch`, `v1/convert` (`/api/v1/convert`); `other` for any route not on the list |
| `queue` | `default`, `light`, `cpu`, `memory`, `gpu` |
| `state` | `waiting`, `active`, `delayed` |
| `reason` | `spawn_error`, `sandbox_unavailable` |
| `source` | `webhook` (an event of the payment provider), `reconcile` (the hourly comparison with the provider's list) |
| `result` | `applied`, `duplicate`, `stale`, `other_subscription`, `unknown_user`, `unattributed`, `ignored`, `missing` |
| `level` | `warn`, `verify_cap`, `hard_cap` |
| `kind` | `error`, `unhandledrejection`, `boundary` (browser crash reports) |
| `role` | `state` (persistent control-plane Redis), `queue` (volatile queue/coordination Redis when separated) |
| `mount` | the host mount path reported by the disk metric (`/` or the scratch mount) |

| Metric | Type | Process | Meaning |
|---|---|---|---|
| `easyconvert_http_requests_total{route,family,outcome}` | counter | web | answers of the convert routes (the 401 and 429 they give included) |
| `easyconvert_http_request_duration_seconds{route,family,outcome}` | histogram | web | seconds from the start of the request to its answer; buckets 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 180 |
| `easyconvert_jobs_total{family,outcome}` | counter | worker | queue jobs that ended; a retried job counts once, when it ends |
| `easyconvert_job_duration_seconds{family,outcome}` | histogram | worker | seconds the last attempt ran (queue wait not included); buckets 0.1 to 3600 |
| `easyconvert_queue_jobs{queue,state}` | gauge | worker | jobs in the queue, read when scraped |
| `easyconvert_queue_oldest_waiting_age_seconds{queue}` | gauge | worker | how long the job that waited longest has waited; 0 when none waits |
| `easyconvert_queue_sample_failures_total` | counter | worker | scrapes in which the queue could not be read (its gauges are left out then) |
| `easyconvert_sandbox_spawn_failures_total{reason}` | counter | both | programs the sandbox did not start |
| `easyconvert_billing_events_total{source,result}` | counter | web (`webhook`), worker (`reconcile`) | subscription changes and what became of them; `unattributed` and `unknown_user` are a subscription no account holds |
| `easyconvert_auth_mail_budget_events_total{level}` | counter | web | daily authentication email budget threshold crossings (`warn`, `verify_cap`, `hard_cap`) |
| `process_start_time_seconds` and the other default process metrics | gauge | both | a restart is `changes(process_start_time_seconds[1h])`; uptime is `time() - process_start_time_seconds` |
| `easyconvert_redis_backup_last_run_success` | gauge | Redis backup service (textfile) | 1 when the last `easyconvert-redis-backup.service` run exited 0, 0 when it failed |
| `easyconvert_redis_backup_last_success_timestamp_seconds{target}` | gauge | Redis backup service (textfile) | Unix time of the last successful backup: `local` for the snapshot on disk, `offhost` for the encrypted upload (absent if never succeeded) |
| `easyconvert_client_errors_total{kind}` | counter | web | accepted browser crash reports of `/api/client-errors`, by kind; a refused or invalid report is not counted |
| `easyconvert_redis_up{role}` | gauge | both | 1 when the process answered `PING` from the configured Redis for that role before the scrape, 0 when it did not or no client exists |
| `easyconvert_redis_used_memory_bytes{role}` | gauge | both | `used_memory` of the configured Redis in bytes for that role before the scrape; absent after a failed sample |
| `easyconvert_redis_maxmemory_bytes{role}` | gauge | both | `maxmemory` of the configured Redis in bytes for that role before the scrape (0 means unlimited); absent after a failed sample |
| `easyconvert_redis_aof_last_write_ok{role}` | gauge | both | 1 when Redis reported `aof_last_write_status:ok` with AOF enabled, 0 on `err`; absent when AOF is disabled or the sample failed |
| `easyconvert_redis_aof_last_bgrewrite_ok{role}` | gauge | both | 1 when Redis reported `aof_last_bgrewrite_status:ok` with AOF enabled, 0 on `err`; absent when AOF is disabled or the sample failed |
| `easyconvert_host_disk_used_percent{mount}` | gauge | host disk metrics (textfile) | disk usage percentage of `/` and `EASYCONVERT_SCRATCH_DIR`, written every minute by `deploy/oci/host-metrics.sh` into the same textfile directory as the backup metric |

Notes for reading them:

- Counters start from 0 at a restart; use `rate()` and `increase()`, which handle that.
- Every worker reports all five queues, so take `max by (queue)` of the queue gauges. A worker that cannot be scraped (`up == 0`) is the signal when none is running; the queue gauges are gone with it.
- Only the three convert routes are timed. The job submission (`POST /api/v1/jobs`), the uploads and the pages are not; a job is measured by the worker metrics once it runs. An answer that a wrapper gives before the convert handler runs (a body declared too large, a full disk) is not counted. A batch counts under the family of its first file.
- The outcome records of `src/lib/api/conversion-outcome-log.ts` are emitted as structured NDJSON through `src/lib/logger.ts` and remain the place to find which request failed; the metrics say how many.

## The objectives

The window is **28 days, rolling**. The objectives are **starting values**: no production traffic has been measured yet. They are a first reading against which the first 28 days of traffic are judged, and they are to be revised then (policy entry 179, "Revisit when").

**Availability** is the share of the requests that the service could be blamed for and answered. A refusal (4xx) is the client's to fix and is not counted against it; a 503, a 500 and a deadline overrun (504) are. For the synchronous routes:

```
sum(increase(easyconvert_http_requests_total{family="F",outcome="ok"}[28d]))
/
sum(increase(easyconvert_http_requests_total{family="F",outcome=~"ok|failed|timed_out"}[28d]))
```

For conversions run as queue jobs, the same with `easyconvert_jobs_total`.

**Latency** is the share of the answered conversions (`outcome="ok"`) that took at most the target. "The 95th percentile is at most T" is the same statement as "at least 95 percent took at most T", which is read off the bucket edge without interpolation (every target below is a bucket edge):

```
sum(increase(easyconvert_http_request_duration_seconds_bucket{family="F",outcome="ok",le="T"}[28d]))
/
sum(increase(easyconvert_http_request_duration_seconds_count{family="F",outcome="ok"}[28d]))   >= 0.95
```

For a graph, `histogram_quantile(0.95, sum by (le) (rate(easyconvert_http_request_duration_seconds_bucket{family="F",outcome="ok"}[1h])))`. For the run of a queue job, the same with `easyconvert_job_duration_seconds`; the wait in the queue is its own signal (`easyconvert_queue_oldest_waiting_age_seconds`) and gets its threshold with the alerts.

**Error budget** is what the availability target leaves: 0.5 percent of the eligible requests of a family in 28 days (about 3 hours 22 minutes of total outage, for a family that is asked for all the time).

| Family | Availability (28 days) | p95 latency of an answered conversion | Real-world corpus p95 (basis) |
|---|---|---|---|
| font | 99.5 % | 5 s | 0.6 s |
| cad | 99.5 % | 5 s | 0.4 s |
| archive | 99.5 % | 5 s | 1.0 s |
| audio | 99.5 % | 5 s | 1.0 s |
| data | 99.5 % | 10 s | 1.4 s |
| ebook | 99.5 % | 10 s | 1.3 s |
| spreadsheet | 99.5 % | 10 s | 2.4 s |
| image | 99.5 % | 20 s | 3.2 s |
| document | 99.5 % | 20 s | 3.9 s |
| video | 99.5 % | 20 s | 4.5 s |
| presentation | 99.5 % | 30 s | 7.1 s |
| vector | 99.5 % | 60 s | 10.1 s |

### Where the numbers come from

- **Latency.** The nightly real-world corpus run of 2026-11-07 (workflow `nightly.yml`, run 42358791023, artifact `realworld-results`) converted 18,794 files. Grouped by the registry category of the source, the 95th percentile of the files that converted is the last column. Each target is **four times that figure, rounded up to the next of 5, 10, 20, 30 and 60 s, and never below 5 s**. The factor of four is an assumption, not a measurement: the corpus times the conversion alone, in one process on a CI runner, and production adds the request, the queue, the sandbox start and a host with 3.5 cores shared by the web and the worker. The floor of 5 s keeps a family measured on fifty files (font, cad, ebook) from getting a target finer than the overhead.
- **The nightly speed rows** (`bench/`, the parity gate) compare each conversion with the reference tool and pass when the lower bound of the speed ratio is at least 0.90; of the 221 rows of the same night, 220 were at or above the reference and 1 was a tracked gap now at parity, none failing. They give a ratio, not a duration, so they say that no family is slower than its reference tool beyond the allowance; they do not set a figure.
- **The deploy smoke** (`deploy/oci/deploy.sh`) converts one 1x1 picture through the sandbox and fails the release when it is not answered within 60 s. It proves that the path from the proxy to the sandbox works and gives an upper bound of 60 s for the smallest conversion; it is not a latency measurement, and the objectives above are not derived from it.
- **Availability.** The same corpus run had no crash, no hang and no output that failed its check: 18,294 conversions answered, 500 files refused (4xx), none failed. A fault of the engines is not what is expected to cost availability; the host is: a single machine, restarted for each deployment, with no second replica. 99.5 percent leaves about 3 hours 22 minutes in 28 days for that, which the 15-minute readiness probe can see. The same value is given to every family because the corpus shows no difference between them; a family that costs more than its share of the budget gets its own value at the first review.
- **Limits that bound the figures.** A synchronous conversion is cut at 90 s (`SYNC_DEADLINE_MAX_MS`, `src/lib/queue/job-deadline.ts`), below the CDN's 100 s first-byte timeout, so the application answers 504 before the edge 524; no latency target is above 60 s. A conversion that needs longer is a job (`POST /api/v1/jobs`).

## Alert rules and runbook

The Prometheus alert rules live in [`deploy/oci/prometheus-alerts.yml`](../deploy/oci/prometheus-alerts.yml) (rule group `easyconvert`) and link each alert to its runbook entry in [`docs/operations/alerts.md`](operations/alerts.md):

- `EasyConvertErrorBudgetBurn` ([`docs/operations/alerts.md#alert-error-budget-burn`](operations/alerts.md#alert-error-budget-burn)): 14.4x multi-window (`1h` and `6h`) burn rate on the 99.5% availability objective (`> 0.072` failure share with at least 20 eligible completions in `1h`), grouped by `family`, for `5m`.
- `EasyConvertQueueAgeHigh` ([`docs/operations/alerts.md#alert-queue-age`](operations/alerts.md#alert-queue-age)): oldest waiting job in any queue above 300 seconds (`max by (queue) (easyconvert_queue_oldest_waiting_age_seconds) > 300`) or no worker scraped (`max(up{job="easyconvert-worker"}) == 0`), for `5m`.
- `EasyConvertWorkerRestarts` ([`docs/operations/alerts.md#alert-worker-restarts`](operations/alerts.md#alert-worker-restarts)): three or more worker restarts in 15 minutes (`changes(process_start_time_seconds{job="easyconvert-worker"}[15m]) >= 3`), for `0m`.
- `EasyConvertBillingUnmatched` ([`docs/operations/alerts.md#alert-billing-unmatched`](operations/alerts.md#alert-billing-unmatched)): a subscription change or a listed subscription that no account holds (`easyconvert_billing_events_total` with `result` `unattributed` or `unknown_user` rising in `1h`), for `0m`.
- `EasyConvertAuthMailBudgetWarning` ([`docs/operations/alerts.md#alert-auth-mail-budget-warn`](operations/alerts.md#alert-auth-mail-budget-warn)): daily authentication email volume reached `warn` (`easyconvert_auth_mail_budget_events_total` with `level` `warn` rising in `1h`), for `0m`.
- `EasyConvertAuthMailBudgetReached` ([`docs/operations/alerts.md#alert-auth-mail-budget`](operations/alerts.md#alert-auth-mail-budget)): daily authentication email volume reached `verify_cap` or `hard_cap` (`easyconvert_auth_mail_budget_events_total` with `level` `verify_cap` or `hard_cap` rising in `1h`), for `0m`.
- `EasyConvertRedisBackupFailed` ([`docs/operations/alerts.md#alert-redis-backup-failed`](operations/alerts.md#alert-redis-backup-failed)): the last Redis backup run failed (`easyconvert_redis_backup_last_run_success{job="easyconvert-redis-backup"}` is `0`), for `0m`.
- `EasyConvertRedisBackupStale` ([`docs/operations/alerts.md#alert-redis-backup-stale`](operations/alerts.md#alert-redis-backup-stale)): no successful encrypted off-host Redis backup in the last 7 hours (`time() - max(easyconvert_redis_backup_last_success_timestamp_seconds{job="easyconvert-redis-backup",target="offhost"}) > 25200`) or its timestamp metric is absent, for `5m`.
- `EasyConvertWebDown` ([`docs/operations/alerts.md#alert-web-down`](operations/alerts.md#alert-web-down)): the `easyconvert-web` scrape target is down or absent (`up{job="easyconvert-web"} == 0` or `absent(...)`), for `1m`.
- `EasyConvertWebRestarts` ([`docs/operations/alerts.md#alert-web-restarts`](operations/alerts.md#alert-web-restarts)): three or more web restarts in 15 minutes (`changes(process_start_time_seconds{job="easyconvert-web"}[15m]) >= 3`), for `0m`.
- `EasyConvertRedisDown` ([`docs/operations/alerts.md#alert-redis-down`](operations/alerts.md#alert-redis-down)): a web or worker process reports Redis unreachable (`min(easyconvert_redis_up{job=~"easyconvert-web|easyconvert-worker"}) == 0` or the metric is absent), for `2m`.
- `EasyConvertRedisMemoryHigh` ([`docs/operations/alerts.md#alert-redis-memory-high`](operations/alerts.md#alert-redis-memory-high)): Redis `used_memory / maxmemory` per `role` stays above `0.85` (with a finite `maxmemory`) for `5m`.
- `EasyConvertRedisAofError` ([`docs/operations/alerts.md#alert-redis-aof-error`](operations/alerts.md#alert-redis-aof-error)): Redis reports `aof_last_write_status` or `aof_last_bgrewrite_status` as `err` (`easyconvert_redis_aof_last_write_ok == 0` or `easyconvert_redis_aof_last_bgrewrite_ok == 0`) for `1m`.
- `EasyConvertHostDiskHigh` ([`docs/operations/alerts.md#alert-host-disk`](operations/alerts.md#alert-host-disk)): `/` or the scratch mount stays at 90 percent or more (`max by (mount) (easyconvert_host_disk_used_percent) >= 90`), for `5m`.
- `EasyConvertClientErrorSpike` ([`docs/operations/alerts.md#alert-client-error-spike`](operations/alerts.md#alert-client-error-spike)): at least 10 accepted browser crash reports of one kind in 15 minutes (`sum by (kind) (increase(easyconvert_client_errors_total[15m])) >= 10`), for `5m`.

Server and worker processes emit structured NDJSON log lines via `src/lib/logger.ts` (`LOG_LEVEL` controls verbosity, defaulting to `info`; `debug`/`info` write to stdout and `warn`/`error` write to stderr). Correlation fields (`requestId`, `jobId`, `nodeId`, `userId`) propagate through `AsyncLocalStorage` (`withLogContext`), and every message and structured field passes through `redactForOutput` and `maskServerText` before serialization.
