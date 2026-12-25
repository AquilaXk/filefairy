# Alert runbook

One entry for each alert rule in [`deploy/oci/prometheus-alerts.yml`](../../deploy/oci/prometheus-alerts.yml) that [slo.md](../slo.md) names: the burn of the error budget ([`EasyConvertErrorBudgetBurn`](#alert-error-budget-burn)), the age of the queue ([`EasyConvertQueueAgeHigh`](#alert-queue-age)), the restarts of the worker ([`EasyConvertWorkerRestarts`](#alert-worker-restarts)), a subscription that no account holds ([`EasyConvertBillingUnmatched`](#alert-billing-unmatched)), the daily authentication mail budget warning ([`EasyConvertAuthMailBudgetWarning`](#alert-auth-mail-budget-warn)) and cap ([`EasyConvertAuthMailBudgetReached`](#alert-auth-mail-budget)), a failed Redis backup run ([`EasyConvertRedisBackupFailed`](#alert-redis-backup-failed)), no successful off-host Redis backup in the last 7 hours ([`EasyConvertRedisBackupStale`](#alert-redis-backup-stale)), the web target down ([`EasyConvertWebDown`](#alert-web-down)) or restarting ([`EasyConvertWebRestarts`](#alert-web-restarts)), Redis unreachable ([`EasyConvertRedisDown`](#alert-redis-down)), above 85 percent of its memory cap ([`EasyConvertRedisMemoryHigh`](#alert-redis-memory-high)), or reporting an AOF write/rewrite error ([`EasyConvertRedisAofError`](#alert-redis-aof-error)), a host disk at 90 percent ([`EasyConvertHostDiskHigh`](#alert-host-disk)), and a spike of browser crash reports ([`EasyConvertClientErrorSpike`](#alert-client-error-spike)). Each rule in `deploy/oci/prometheus-alerts.yml` links to the anchor of its entry below, and the entries are also what to follow when you see the same symptom by hand. The thresholds (how fast a burn, how many seconds of age, how many restarts) are set with the rules in `deploy/oci/prometheus-alerts.yml`, not here; every entry starts from "the alert fired" or "you saw this".

Commands use the shell function `C` of the [README](README.md#your-shell-on-the-host). Each entry ends with how to know it is over. For the incident levels and who is told, see [incidents.md](incidents.md).

<a id="alert-error-budget-burn"></a>
## Alert: error budget burn

**Anchor for the alert:** `docs/operations/alerts.md#alert-error-budget-burn`.

**Means.** A family (image, document, video and so on) is failing, timing out or answering slowly faster than its objective allows ([slo.md](../slo.md#the-objectives)): 99.5 percent available over 28 days, and its p95 latency. Failures are counted as `outcome` `failed` (5xx) and `timed_out` (504) of `easyconvert_http_requests_total` and `easyconvert_jobs_total`; a refusal (4xx) is the client's and does not burn. Users see "something went wrong" or a conversion that does not end. Level: SEV2 for one family, SEV1 when every family burns or the public probe fails.

**First, 5 minutes.**

1. Which family, which route, which outcome. Read the web metrics (README) and compare the three outcomes per `family` and `route`; one family with the others quiet points at an engine or a file type, all families at the host or Redis.
2. Did a deploy happen in the last hour? `readlink /opt/easyconvert/current` (the time is in the name). If yes, **roll back** ([Deploy and roll back](README.md#deploy-and-roll-back)) and watch the burn stop; investigate afterwards.
3. Look at the failures: `C logs --no-color --since 30m web | grep ' failure '` (the lines are `[route] failure {...}` with a request id, the status, the family and the class of the error; file names and passwords are not in them).

**Find the cause.**

| You see | Cause | Do |
| --- | --- | --- |
| `easyconvert_sandbox_spawn_failures_total` rises; `sandbox_unavailable` | The sandbox cannot start (AppArmor profile changed, a kernel update, a missing user namespace) | `C exec -T worker unshare -r -n -- true` must succeed; `docker inspect --format '{{.AppArmorProfile}}' easyconvert-web` must print `easyconvert`; `sudo aa-status | grep -w easyconvert`; load the profile again as in step 7 of [deploy-oci.md](../deploy-oci.md#first-time-setup). A kernel or AppArmor update just before it is the likely cause, and rolling back the release does not help |
| `spawn_error` for one program | An engine binary is missing or crashes in this image | Roll back to the image before; open a bug with the log line |
| 503 with `Retry-After`; disk above 95 percent | Scratch is full; uploads and conversions are refused ([Delete on delivery](../deploy-oci.md#delete-on-delivery)) | `df -h /var/lib/filefairy-data`; `/opt/easyconvert/bin/deploy.sh sweep`; look for a stuck staging directory; results are deleted early by themselves from 85 percent. A disk that fills for good is an incident of its own |
| 503, "quota store offline", or Redis not `healthy` in `C ps` | Redis is down or full | See [Redis alert checks](#redis-checks) below |
| `timed_out` for one family; the latency objective burns | A slow input, a host under load, or an engine that hangs | Check `top` on the host and `docker stats --no-stream`; one huge job holds the CPU; the 120 s deadline ends it by itself. Do not raise the deadline |
| Everything fails, the site answers | The web or worker container is restarting | `C ps`, then the worker entry [below](#alert-worker-restarts) |

<a id="redis-checks"></a>
**Redis checks.** `C ps` (is it `healthy`), `C logs --no-color --tail 50 redis`, and `C exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli INFO memory'`: `used_memory` close to the 256 MB limit means writes are refused (`noeviction`). The queue and the counters grow with load, ended jobs go after 25 hours; a Redis that is full of something else is a bug: keep the output of `INFO keyspace` and `MEMORY STATS`, and raise it with QA before changing the limit. Data damaged or gone: [Restore](backup-and-restore.md#restore).

**Over when.** The failing family answers 200 again (convert a small file of it through the public site), the burn rate the alert reads is back below its threshold, and the Uptime workflow is green. Write the incident note if it was SEV1, or SEV2 for more than an hour.

<a id="alert-queue-age"></a>
## Alert: queue age

**Anchor for the alert:** `docs/operations/alerts.md#alert-queue-age`.

**Means.** The job that has waited longest in a queue has waited too long (`easyconvert_queue_oldest_waiting_age_seconds{queue}`, the largest value of any worker, `max by (queue)`). Jobs are accepted (`POST /api/v1/jobs` answers) but not started. The queues are `default`, `light`, `cpu`, `memory` and `gpu`; at launch one `worker` container serves all of them with 4 jobs at a time, and the `split` and `gpu` profiles are off. Level: SEV2; SEV1 when the age grows and no worker is running.

**Check.**

1. Is a worker running? `C ps worker`. Not running or restarting: [worker restarts](#alert-worker-restarts) first. In the metrics, no worker answers means no queue gauges at all (the `up == 0` signal).
2. Is the queue readable? `easyconvert_queue_sample_failures_total` rising means the worker cannot read Redis: [Redis checks](#redis-checks).
3. Is the worker busy or stuck? Read the worker metrics (README, port 9465): `easyconvert_queue_jobs{state="active"}` at the concurrency of 4 for a long time, and `easyconvert_jobs_total` not rising, mean the slots are held by long jobs or hung ones. `C logs --no-color --tail 100 worker` shows the jobs, and a line "ignored its abort ... Recycling the worker" is the engine hanging (the worker recycles itself).
4. A job sits in `delayed`? A retry waiting for its backoff is normal; the age counts the waiting set only.

**Do.**

| Cause | Action |
| --- | --- |
| The worker is down or crash-looping | [Worker restarts](#alert-worker-restarts) |
| Redis unreachable or full | [Redis checks](#redis-checks) |
| A burst of heavy jobs (a queue of large videos or documents) | Wait; the age falls as the queue drains. Check that the rate of `easyconvert_jobs_total` is not zero. Do not raise `EASYCONVERT_WORKER_CONCURRENCY` or the budget: the host has 3.5 cores for web and worker, and a change of the env secret needs QA and a deploy |
| One job hangs the slot and does not end | The stalled sweep and the deadline end it; if the worker does not recycle in 5 minutes, `C restart worker` (the stalled sweep retries or fails the job) |

Do not delete jobs from Redis by hand: the steps the worker takes when a job ends (settling the quota, the webhook) would not run.

**Over when.** `easyconvert_queue_oldest_waiting_age_seconds` is 0 or falling for every queue, and a job submitted through the public API (a small PNG to JPG) completes.

<a id="alert-worker-restarts"></a>
## Alert: worker restarts

**Anchor for the alert:** `docs/operations/alerts.md#alert-worker-restarts`.

**Means.** A worker process started again more often than expected (`changes(process_start_time_seconds{job="easyconvert-worker"}[15m])` of the worker job). Some restarts are by design: the worker drains and exits when it has handled its number of jobs or its memory (`WORKER_MAX_RSS_MB`, 4096) is over the line, and when a job ignored its abort; the container restarts it (`restart: unless-stopped`). A rate above that, or restarts that do not stop, are a crash loop. Jobs of a killed worker are found by the stalled sweep (it runs every 15 seconds and acts once the job's heartbeat has expired) and retried or failed. Level: SEV2; SEV1 when the worker never stays up.

**Check.**

1. State and count: `docker inspect --format 'restarts={{.RestartCount}} oomkilled={{.State.OOMKilled}} exit={{.State.ExitCode}} started={{.State.StartedAt}}' $(C ps -q worker)`.
2. Why it stopped: `C logs --no-color --tail 200 worker`. "Self-recycling triggered (reason: ...)" is by design; the reason is `job_count` or `rss_memory`. A stack trace is a crash. `OOMKilled=true` means the container passed its memory limit (14 GiB at the default budget): one job needs more than the host gives.
3. The host: `free -m`, `dmesg -T | tail` (the kernel's OOM killer), `df -h /var/lib/filefairy-data` (a full disk stops the worker from writing).
4. Did a deploy just change it? `readlink /opt/easyconvert/current`.

**Do.**

| Cause | Action |
| --- | --- |
| Started right after a deploy | Roll back |
| `rss_memory` recycles every few minutes | A job type leaks or is heavy. Find the family in the logs (the job lines carry it); keep the log; no action is needed for the service while jobs finish, open a bug |
| `OOMKilled=true` | The job that was running when it died is the cause. Its input is in the log line with the request id; do not run it again by hand on the host. Roll back if it started with a deploy; otherwise open a bug and keep the log |
| A crash with a stack trace at start (config, Redis URL, sandbox) | The log names it; a bad env secret needs QA and a deploy, never an edit in `current/.env` |
| Redis refuses the connection | [Redis checks](#redis-checks) |

**Over when.** The worker has stayed up for 30 minutes (`C ps worker` shows the `Up` time), `RestartCount` stopped rising, the queue age is 0, and a small conversion through the API completes.

<a id="alert-billing-unmatched"></a>
## Alert: subscription with no account

**Anchor for the alert:** `docs/operations/alerts.md#alert-billing-unmatched`.

**Means.** `easyconvert_billing_events_total` counted a `result` of `unattributed` or `unknown_user` in the last hour, from the `source` `webhook` (the web process: Paddle sent an event) or `reconcile` (the worker: the hourly comparison with Paddle's list found a subscription that gives a plan). `unattributed`: the subscription carries no account binding that this server signed and no index entry, so no account can be given its plan; the payment is taken and nobody holds the plan. `unknown_user`: the subscription names an account that no longer exists (it was erased while the subscription was live). Paddle sends an event once and is answered 200, so it does not send it again, and the reconcile run counts the subscription again every hour until it is settled. Level: SEV2; the customer is waiting for a plan they paid for.

**Check.**

1. The log lines: `C logs --no-color --since 2h web worker | grep '\[billing\]'`. A webhook line names the event id (`evt_...`); a reconcile line names the subscription id (`sub_...`) and the customer id.
2. In the Paddle dashboard open the subscription (a webhook line: the notification of that event id first). Note the customer's email and the plan.
3. Was the purchase made through the checkout of the site? A subscription made in the dashboard, or by a checkout from before the webhook secret changed (the account binding is signed with that secret), has no binding.

**Do.**

| Cause | Action |
| --- | --- |
| A real customer, binding lost (secret changed, or made by hand at Paddle) | Find the account by the customer's email and set its plan by hand: `node dist/set-account-tier.js --user <email> --tier <plan> --apply` ([deploy-oci.md](../deploy-oci.md)). Tell QA; the subscription stays unattached, so the plan does not end with it, and the alert goes on until the subscription is canceled at Paddle or QA decides |
| `unknown_user`: the account was erased | The erasure plan warns that Paddle keeps charging a live subscription. Cancel it in the Paddle dashboard (and refund if QA says so) |
| A test subscription of the sandbox on a production key, or one nobody can place | Cancel it in the dashboard; QA decides on refunds |

Never edit the subscription keys in Redis by hand: the record, its index and the account's plan are written by one script.

**Over when.** The subscription is canceled at Paddle or its account holds the plan, and `increase(easyconvert_billing_events_total{result=~"unattributed|unknown_user"}[1h])` is 0 (a reconcile run is every hour; the alert resolves at the next one).

<a id="alert-auth-mail-budget-warn"></a>
## Alert: daily authentication mail budget warning

**Anchor for the alert:** `docs/operations/alerts.md#alert-auth-mail-budget-warn`.

**Means.** `easyconvert_auth_mail_budget_events_total` recorded `level="warn"` (`AUTH_MAIL_DAILY_WARN = 350`/day default), so the day's authentication mail count reached the warning share before verification mails stop at `AUTH_MAIL_DAILY_VERIFY_CAP` (400) and all authentication mails stop at `AUTH_MAIL_DAILY_HARD_CAP` (480). Level: not an incident; move authentication mail to a dedicated provider or raise the three limits before sign-ups reach the cap.

**Check.**

1. Logs: `C logs --no-color --since 24h web | grep 'auth_mail_budget'` shows the exact timestamp and threshold (`level=warn` first, then `level=cap kind=verify` or `kind=reset` when a cap is reached).
2. Read the same sources as the cap entry below to tell growth from abuse: edge log `/var/log/nginx/easyconvert-edge.log` and the Redis counters `easyconvert:{user}:mail_sent:<YYYY-MM-DD>` for abusive sign-up, resend or password-reset traffic.

**Do.**

| Cause | Action |
| --- | --- |
| Sign-ups are growing toward the mail provider's daily limit | Move authentication mail to a dedicated transactional provider, then raise `AUTH_MAIL_DAILY_WARN`, `AUTH_MAIL_DAILY_VERIFY_CAP` and `AUTH_MAIL_DAILY_HARD_CAP` in `EASYCONVERT_ENV` (QA approval and deploy) |
| Abuse from one source or account | Follow the abuse checks and account suspension of the [cap entry](#alert-auth-mail-budget) below |

**Over when.** The UTC day rolls over (the counter resets at 00:00 UTC) or the limits are raised for a provider with room, so verification and password-reset flows have capacity again.

<a id="alert-auth-mail-budget"></a>
## Alert: daily authentication mail budget reached

**Anchor for the alert:** `docs/operations/alerts.md#alert-auth-mail-budget`.

**Means.** `easyconvert_auth_mail_budget_events_total` recorded `level="verify_cap"` (`MAIL_DAILY_VERIFY_CAP = 400`/day default, after warning at `MAIL_DAILY_WARN = 350`/day, stopping verification mails while reserving capacity for password resets) or `level="hard_cap"` (`MAIL_DAILY_HARD_CAP = 480`/day default, stopping all authentication emails until UTC midnight). Level: SEV2 when verification emails are shed (`verify_cap`); SEV1 when password-reset emails also stop (`hard_cap`).

**Check.**

1. Logs: `C logs --no-color --since 6h web | grep 'auth_mail_budget'` shows the exact timestamp and threshold (`level=warn`, `level=cap kind=verify` or `kind=reset`).
2. Edge logs: inspect `/var/log/nginx/easyconvert-edge.log` and Redis counters (`easyconvert:{user}:mail_sent:<YYYY-MM-DD>`) for abusive `/api/auth/register`, `/api/auth/email-verification/resend`, or `/api/auth/password-reset/request` traffic from one source.
3. Account abuse check: if an offending test or abusive account is causing repeated sign-ups/resets, inspect and suspend it via `C exec -T worker node dist/set-account-suspension.js --user <id or email> --suspend --reason "auth mail flood" [--apply]`.

**Over when.** Abuse traffic has stopped and the UTC day rolls over (mail budget resets at 00:00 UTC) so verification and password-reset flows succeed again.

<a id="alert-redis-backup-failed"></a>
## Alert: Redis backup run failed

**Anchor for the alert:** `docs/operations/alerts.md#alert-redis-backup-failed`.

**Means.** The last run of `easyconvert-redis-backup.service` exited non-zero (`easyconvert_redis_backup_last_run_success{job="easyconvert-redis-backup"}` is 0): the local `BGSAVE` snapshot, the checksum check, its pruning, or (when enabled) the encrypted off-host upload failed. Runs happen every 6 hours (00:17, 06:17, 12:17 and 18:17 UTC). The age rule still prunes every run, so 7 days of failures leave no local or remote backup. Level: SEV2; SEV1 when the newest backup is already close to 7 hours old or the failure repeats across runs.

**Check.**

1. Last run and error: `sudo journalctl -u easyconvert-redis-backup.service -n 40 --no-pager` and `systemctl status easyconvert-redis-backup.service --no-pager`.
2. Local copies and timer: `systemctl list-timers easyconvert-redis-backup.timer` and `sudo ls -l --time-style=long-iso /var/lib/filefairy-data/easyconvert/redis-backups/ | tail -n 8`.
3. Off-host copies (names only; never download or decrypt one unless restoring): `sudo node /opt/easyconvert/current/deploy/oci/redis-backup-offhost.mjs --env-file /opt/easyconvert/current/.env list | tail -n 8`.
4. Is Node.js on the service PATH (`command -v node`, `node --version` v20 or later), is Docker/Redis healthy (`C ps`, `C logs --no-color --tail 50 redis`), and is the disk free (`df -h /var/lib/filefairy-data`)?

**Do.**

| Cause | Action |
| --- | --- |
| Redis unreachable or `BGSAVE` refused | [Redis checks](#redis-checks); a full or damaged Redis needs [Restore](backup-and-restore.md#restore) |
| Less than 1 GiB free on `/var/lib/filefairy-data` | Free the disk; the age and count rules keep at most 28 copies of a 256 MB data set |
| Off-host upload failed (network, expired bucket credentials, missing `REDIS_BACKUP_ENCRYPTION_KEY` or bucket env) | Fix the host env through QA and the `EASYCONVERT_ENV` secret, then run one backup by hand (`sudo /opt/easyconvert/bin/redis-backup.sh`); never print the key or credentials |
| `node` missing on the service PATH after a host rebuild | Install Node.js 20 or later on `/usr/local/bin` (never relax the `easyconvert-block-imds` firewall rule) |

**Over when.** The next run exits 0 (`sudo /opt/easyconvert/bin/redis-backup.sh` by hand if needed), `easyconvert_redis_backup_last_run_success` is 1, and the alert resolves in Alertmanager.

<a id="alert-redis-backup-stale"></a>
## Alert: off-host Redis backup stale

**Anchor for the alert:** `docs/operations/alerts.md#alert-redis-backup-stale`.

**Means.** No successful encrypted off-host backup is younger than 7 hours (`time() - max(easyconvert_redis_backup_last_success_timestamp_seconds{target="offhost"}) > 25200`), or the metric is absent (the backup metrics endpoint was not scraped, the backup script never wrote its metric file, or `REDIS_BACKUP_OFFHOST_ENABLED` is not true on the host). With the 6-hour schedule a healthy value is at most about 6 hours old; 7 hours allows one delayed run. Level: SEV1 once no new backup has succeeded for a day, SEV2 before then.

**Check.**

1. Timer state and recent journal: `systemctl list-timers easyconvert-redis-backup.timer`, `sudo journalctl -u easyconvert-redis-backup.service -n 40 --no-pager`.
2. Off-host bucket listing through the host tool (keys only): `sudo node /opt/easyconvert/current/deploy/oci/redis-backup-offhost.mjs --env-file /opt/easyconvert/current/.env list | tail -n 8`; the newest key must be younger than 7 hours.
3. Flag and key presence by name only (never print their values or read `.env`): `sudo grep -q '^REDIS_BACKUP_OFFHOST_ENABLED=true$' /opt/easyconvert/current/.env && echo true || echo false` and `sudo grep -q '^REDIS_BACKUP_ENCRYPTION_KEY=.' /opt/easyconvert/current/.env && echo key-present || echo key-missing`.
4. Metrics sidecar and scrape: `C --profile monitoring ps`, then `C exec -T redis-backup-metrics wget -qO- http://127.0.0.1:9100/metrics | grep easyconvert_redis_backup` (or from host `curl` on the internal network) and check the Prometheus target `easyconvert-redis-backup` is up.
5. Metric file: `sudo cat /var/lib/filefairy-data/easyconvert/redis-backup-metrics/redis-backup.prom` (it holds only timestamps and a 0/1 result).

**Do.**

| Cause | Action |
| --- | --- |
| Last run failed | [Redis backup run failed](#alert-redis-backup-failed) |
| Flag or key not set on the host | Set it in `EASYCONVERT_ENV` (QA and deploy), stage manifests, run a backup by hand, and confirm a new `.rdb.enc` key appears in the listing |
| Metrics sidecar or scrape missing | Enable the monitoring profile (`ALERTMANAGER_WEBHOOK_URL`) and stage the current manifests; confirm `redis-backup-metrics:9100` is scraped; the directory must exist and be mode 0755 with the metric file 0644 |
| Timer disabled or unit missing | Follow the [install steps](backup-and-restore.md#install-once-on-the-host) and enable the timer |

**Over when.** A successful backup has written a fresh encrypted object and a new timestamp within the last 7 hours, `easyconvert_redis_backup_last_success_timestamp_seconds{target="offhost"}` is younger than 7 hours, and the alert resolves.

<a id="alert-web-down"></a>
## Alert: web target down

**Anchor for the alert:** `docs/operations/alerts.md#alert-web-down`.

**Means.** Prometheus cannot scrape the web process (`up{job="easyconvert-web"}` is 0) or the target is absent from its configuration. The public site, its readiness route or its internal metrics listener is not answering. Level: SEV1 when the public readiness route is also down; SEV2 when only the metrics listener or one target is affected.

**Check.**

1. Is the container running? `C ps web`, then `docker inspect --format 'restarts={{.RestartCount}} oomkilled={{.State.OOMKilled}} exit={{.State.ExitCode}}' $(C ps -q web)`.
2. Why it stopped: `C logs --no-color --tail 200 web`; a stack trace is a crash, `OOMKilled=true` is a job above the container memory limit, and a full disk or Redis error is named in the log.
3. Is the public route answering? `curl -s http://127.0.0.1:8090/api/health` and the same through the host nginx; if the loopback answers but the public site does not, check the host nginx site and the origin certificate.
4. Did a deploy just change it? `readlink /opt/easyconvert/current`.

**Do.**

| Cause | Action |
| --- | --- |
| Started right after a deploy | Roll back |
| `OOMKilled=true` | Find the request or job in the log; roll back if it started with a deploy, otherwise keep the log and open a bug |
| Redis down or refusing connections | [Redis checks](#redis-checks) |
| Disk full | [Host disk high](#alert-host-disk) |
| Crash with a stack trace | Keep the log, roll back when a release triggered it, otherwise open a bug |

**Over when.** `up{job="easyconvert-web"}` is 1, `C ps web` shows the container up, `/api/health` answers 200 through the loopback and the public site, and a small conversion through the API completes.

<a id="alert-web-restarts"></a>
## Alert: web restarts

**Anchor for the alert:** `docs/operations/alerts.md#alert-web-restarts`.

**Means.** `changes(process_start_time_seconds{job="easyconvert-web"}[15m])` is at least 3: the web process is a crash loop or the host recycles its container. Level: SEV1 while the site is unreachable, SEV2 when it recovers between restarts.

**Check.**

1. State and count with `docker inspect` as in the web down check.
2. `C logs --no-color --tail 200 web` for the reason; an OOM kill, a bad env value or an unreachable Redis is named there.
3. `free -m`, `df -h /var/lib/filefairy-data`, and `C ps` for the sibling containers.
4. `readlink /opt/easyconvert/current` to see whether a deploy started it.

**Do.**

| Cause | Action |
| --- | --- |
| Right after a deploy | Roll back |
| `OOMKilled=true` | Keep the log, roll back if it started with a deploy; open a bug otherwise |
| Redis or disk failure | [Redis checks](#redis-checks) or [Host disk high](#alert-host-disk) |
| Bad env value or sandbox refusal at start | Report it to QA; never edit `current/.env` by hand |

**Over when.** The `Up` time is more than 30 minutes, `RestartCount` stopped rising and `/api/health` answers 200.

<a id="alert-redis-down"></a>
## Alert: Redis unreachable

**Anchor for the alert:** `docs/operations/alerts.md#alert-redis-down`.

**Means.** `min(easyconvert_redis_up{job=~"easyconvert-web|easyconvert-worker"}) == 0` or the metric is absent: at least one web or worker process could not answer `PING` from the configured Redis when scraped. Uploads, sessions, quota counters and jobs fail or answer 503 `quota store offline`. Level: SEV1 when both processes report 0 or the public readiness route is 503; SEV2 for one process while the other works.

**Check.**

1. `C ps redis`; `C logs --no-color --tail 100 redis`; `C exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli INFO memory'` for `used_memory`, `maxmemory` and `loading`.
2. `C exec -T web node -e "fetch('http://127.0.0.1:9464/metrics').then(r=>r.text()).then(t=>t.split('\n').filter(l=>l.includes('redis_up')).join('\n'))"`.
3. Edit the web and worker logs for `ECONNREFUSED`, `NOAUTH`, `OOM` or a password mismatch. Never print the password or a Redis URL.

**Do.**

| Cause | Action |
| --- | --- |
| Container down or restarting | `C ps redis`, fix the cause the log names; a corrupt append-only file needs [Restore](backup-and-restore.md#restore) |
| Memory full (noeviction) | [Redis memory high](#alert-redis-memory-high); a Redis full of leaked keys is a bug to report with `INFO keyspace` |
| Wrong or missing password after a secret change | Ask QA and deploy the correct env secret; never edit the running container |
| Host disk full | [Host disk high](#alert-host-disk) |

**Over when.** Both jobs report `easyconvert_redis_up 1`, `PING` answers `PONG`, `/api/health` answers 200 and a queued job completes.

<a id="alert-redis-memory-high"></a>
## Alert: Redis memory high

**Anchor for the alert:** `docs/operations/alerts.md#alert-redis-memory-high`.

**Means.** `used_memory` stayed above 85 percent of `maxmemory` (256 MB at the launch budget) for 5 minutes. Redis runs with `noeviction`: once full, every write is refused, including sign-ups, quota changes and new jobs. The memory gauge is read from `INFO memory` by each scraping process. Level: SEV2; SEV1 once Redis refuses writes (`OOM command not allowed`).

**Check.**

1. `C exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli INFO memory'` and `INFO keyspace`.
2. Which key families grew: `C exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --scan --count 200 | cut -d: -f1-2 | sort | uniq -c | sort -rn | head'` (names only; do not print secret values).
3. `C logs --no-color --since 1h web worker | grep -i 'rate\|quota\|queue\|error'` for a traffic spike or a leak.

**Do.**

| Cause | Action |
| --- | --- |
| A burst of queued jobs or traffic | Let the queue drain, watch `easyconvert_queue_jobs`; do not delete jobs from Redis by hand |
| Append-only rewrite in progress | Wait for `aof_rewrite_in_progress:0`; memory returns to normal |
| Growth from a leak or an abusive client | Keep the keyspace evidence, report to QA; block or raise the limit only with QA's decision |
| A larger host budget is needed | QA changes `EASYCONVERT_BUDGET_MEMORY_GB` and redeploys; the derived `maxmemory` scales with it |

**Over when.** `easyconvert_redis_used_memory_bytes / easyconvert_redis_maxmemory_bytes` is below 0.80 for 5 minutes and Redis answers writes.

<a id="alert-redis-aof-error"></a>
## Alert: Redis AOF write or rewrite error

**Anchor for the alert:** `docs/operations/alerts.md#alert-redis-aof-error`.

**Means.** `easyconvert_redis_aof_last_write_ok{role}` or `easyconvert_redis_aof_last_bgrewrite_ok{role}` is `0` (`aof_last_write_status:err` or `aof_last_bgrewrite_status:err` from `INFO persistence`) for 1 minute. Durable append-only persistence on the state Redis is failing, usually because the volume is full, read-only, or hitting I/O errors during `fsync` or `BGREWRITEAOF`. Level: SEV1 while writes cannot be persisted durably.

**Check.**

1. `C exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli INFO persistence'` to inspect `aof_last_write_status`, `aof_last_bgrewrite_status`, `aof_current_size`, and `aof_rewrite_in_progress`.
2. `C logs --no-color --tail 100 redis` for AOF write, `fsync`, or permission errors.
3. `df -h / /var/lib/filefairy-data` and `dmesg -T | tail -n 30` for disk exhaustion or block-device I/O errors.

**Do.**

| Cause | Action |
| --- | --- |
| Disk full on the data volume | Free space as in [Host disk high](#alert-host-disk), then run `BGREWRITEAOF` and verify `aof_last_write_status:ok` and `aof_last_bgrewrite_status:ok` |
| Transient rewrite failure after I/O spike | Trigger `BGREWRITEAOF` once the volume is healthy and confirm both status fields return to `ok` |
| Corrupt AOF or unrecoverable volume error | Follow [Restore](backup-and-restore.md#restore) from the latest verified backup |

**Over when.** `INFO persistence` reports `aof_last_write_status:ok` and `aof_last_bgrewrite_status:ok`, both gauges return to `1`, and the alert resolves.

<a id="alert-host-disk"></a>
## Alert: host disk high

**Anchor for the alert:** `docs/operations/alerts.md#alert-host-disk`.

**Means.** `df` on the boot volume (`/`) or the capped scratch mount (`EASYCONVERT_SCRATCH_DIR`) stayed at 90 percent or more for 5 minutes, from the minute textfile written by `deploy/oci/host-metrics.sh` (`easyconvert_host_disk_used_percent{mount}`). Above 95 percent the application refuses uploads and conversions with 503 `Retry-After`; a full data volume also stops Redis backups, logs and container starts. Level: SEV2 at 90 percent; SEV1 at 95 percent or when the disk is full.

**Check.**

1. `df -h / /var/lib/filefairy-data; /opt/easyconvert/bin/deploy.sh guard`.
2. Which mount is high: the scratch mount holds only in-flight files and results; the root volume holds images, logs, `.env` files and Redis copies.
3. Scratch: `C exec -T worker sh -c 'du -sh /shared/storage/* /tmp/* 2>/dev/null | sort -h | tail'`; the application deletes delivered results first and runs the sweep hourly. `sudo /opt/easyconvert/bin/deploy.sh sweep` clears stale entries.
4. Root: `sudo du -xh --max-depth=2 /var/lib /var/log /opt/easyconvert 2>/dev/null | sort -h | tail`; check `/var/log/nginx/easyconvert-edge.log` and old releases under `/opt/easyconvert/releases` (only two are kept).

**Do.**

| Cause | Action |
| --- | --- |
| Scratch nearly full | Wait for retention to delete results, or run `deploy.sh sweep`; never remove a live job directory by hand |
| Stuck staging directory | Name it in a bug report and remove only an entry older than two hours that no job references |
| Old release or image | `deploy.sh` keeps two releases; `reconcile` or a deploy prunes unused images of this stack only |
| Log growth | Check the distribution rotation of nginx logs; do not add a second logrotate stanza |
| Root volume full for another reason | Free space only through QA; never delete Redis data or another service's files |

**Over when.** `easyconvert_host_disk_used_percent` is below 85 for every mount, `deploy.sh guard` passes and a conversion succeeds.

<a id="alert-client-error-spike"></a>
## Alert: browser crash report spike

**Anchor for the alert:** `docs/operations/alerts.md#alert-client-error-spike`.

**Means.** `easyconvert_client_errors_total{kind}` counted at least 10 accepted reports of one kind (page `error`, `unhandledrejection` or error `boundary`) in 15 minutes for 5 minutes. The route `/api/client-errors` sanitises each report before logging it and never stores a file name, address, token or page content. Level: SEV2; SEV1 when the whole converter cannot be used.

**Check.**

1. `C logs --no-color --since 1h web | grep '\[client-error\]' | tail -n 50` shows the kind, error name, scrubbed message, `frames` and `path` of each report.
2. Are the reports from one release (`release`) or one page (`path`)? `readlink /opt/easyconvert/current` and the deploy time tell whether a release introduced it.
3. Is the page failing for you? Open the reported page on the public site and try a small conversion; check the browser console for the same error.
4. Check `/api/health` and the web logs for a server-side fault behind it.

**Do.**

| Cause | Action |
| --- | --- |
| Started right after a deploy | Roll back |
| One page or one format pair after a change | Report to QA with the log line, path and release; do not include file names from users |
| A third-party script or browser extension | Confirm it is not in the site's frames (`/other`) and report; the report count is only the site's own scripts |
| Flood of reports from a client | The route rate-limits by address; keep the log lines and report abuse |

**Over when.** `sum by (kind) (increase(easyconvert_client_errors_total[15m]))` is below the threshold for 15 minutes and the reported page works in a browser.
